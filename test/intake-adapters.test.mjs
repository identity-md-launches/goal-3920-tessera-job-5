import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIntakeService, DEFAULT_INTAKE_LIMITS, intakePolicyDigest } from "../dist/intake/index.js";
import {
  createAuthorizer, createMemoryStore, openPostgresStore, PersistenceError,
} from "../dist/persistence/index.js";
import { dump } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";
import { digest, inspection, interruptPublication } from "./support/intake-adapters.mjs";

const actor = { id: "adapter-operator" };
const grant = { id: "inspect", actions: ["intake.run"], actorId: actor.id, recordTypes: "*" };
const authorizer = createAuthorizer([grant]);
const scannerVersion = "adapter-1";
const policyDigest = intakePolicyDigest(DEFAULT_INTAKE_LIMITS);
const at = ms => new Date(Date.UTC(2028, 0, 1) + ms).toISOString();
const start = (api, request) => api.start(actor, grant, request);
const status = (api, { operationRef, path }) =>
  api.status(actor, grant, { operationRef, path, scannerVersion, policyDigest });

function succeeded(result) {
  assert.equal(result.status, "succeeded", result.error?.code ?? result.code);
  assert.equal(result.receipt.operationRef, result.operationRef);
  return result;
}

async function backend(t, kind, dir) {
  if (kind === "memory") {
    const store = createMemoryStore();
    t.after(() => store.close());
    return { store, peer: store };
  }
  const live = kind === "live" && await (await import("./support/persistence/real-postgres.mjs")).sandbox(t);
  const open = async migrate => {
    const client = live ? live.client() : await openPglite(join(dir, "postgres"));
    t.after(() => client.close());
    const store = await openPostgresStore({ client, migrate, ownsClient: true });
    t.after(() => store.close());
    return { client, store };
  };
  const db = await open(true);
  // PGlite serializes transactions on a single connection. Only the live
  // fixture creates separate pools against the same disposable schema.
  return {
    ...db,
    async restart() {
      await db.store.close();
      Object.assign(db, await open(false));
      return { ...db, peer: live ? await live.store(false) : db.store };
    },
  };
}

async function conformance(t, kind) {
  const dir = await mkdtemp(join(tmpdir(), "intake-adapters-"));
  let db;
  t.after(async () => {
    try { await db?.store.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  db = await backend(t, kind, dir);
  let now = at(0);
  const service = (runner, options = {}) => createIntakeService({
    store: db.store, authorizer, owner: "first", scannerVersion, clock: () => now, runner, ...options,
  });
  const peer = runner => service(runner, { owner: "second", store: db.peer });
  const request = operationRef => ({ operationRef, path: join(dir, operationRef), kind: "directory" });
  const entries = [["a.bin", "abc"], ["b.bin", "12345"]];

  async function paused(api, req, runner, body) {
    const pending = start(api, req);
    try {
      await Promise.race([runner.reached, pending.then(r => assert.fail("stopped before checkpoint: " + r.status))]);
      await body();
    } finally {
      runner.resume();
      await pending;
    }
    return pending;
  }

  const req = request("progress");
  const expected = { status: "active", files: entries.map(([path, bytes]) => ({
    path, state: "hashing", bytesDone: bytes.length, bytesTotal: bytes.length, at: now,
  })) };
  const history = () => db.client.query("SELECT * FROM tessera_schema_migrations ORDER BY version").then(r => r.rows);
  const before = db.client && await history();
  await t.test("first use, per-file status and local cancellation", async () => {
    const runner = inspection(entries, true);
    const api = service(runner);
    assert.deepEqual(await status(api, req), { status: "unknown" });
    assert.equal((await api.start(actor, { ...grant }, req)).status, "denied");
    if (db.client) {
      const result = await db.client.query("SELECT to_regclass('tessera_private_migrations') IS NULL AS absent");
      assert.equal(result.rows[0].absent, true);
    }
    const cancelled = await paused(api, req, runner, async () => {
      assert.deepEqual(await status(api, req), expected);
      assert.deepEqual(await status(api, { ...req, path: dir }), { status: "unknown" });
      assert.equal((await service().cancel(req.operationRef)).status, "not-running");
      assert.equal((await api.cancel(req.operationRef)).status, "accepted");
    });
    assert.deepEqual(cancelled, { status: "running-failed", operationRef: req.operationRef, code: "cancelled" });
    assert.equal((await api.cancel(req.operationRef)).status, "not-running");
    assert.equal((await db.store.read(dump)).counts.operations, 0);
    if (db.client) {
      assert.deepEqual(await history(), before);
      const rows = await db.client.query("SELECT version, name FROM tessera_private_migrations ORDER BY version");
      assert.deepEqual(rows.rows, [{ version: 1, name: "intake-private-state" }]);
    }
  });

  if (db.restart) Object.assign(db, await db.restart());
  await t.test("fresh worker sees interrupted progress and can immediately reclaim", async () => {
    const api = peer(inspection(entries));
    assert.deepEqual(await status(api, req), expected);
    succeeded(await start(api, req));
    assert.deepEqual(await status(api, req), { status: "settled", settledAt: now });
  });

  await t.test("real child, durable replay after input removal and conflicting request", async () => {
    const req = request("real");
    await mkdir(req.path);
    await writeFile(join(req.path, "model.bin"), "measured");
    const first = succeeded(await start(service(), req));
    assert.equal(first.profile, "process");
    assert.equal(first.replayed, false);
    await rm(req.path, { recursive: true });
    const snapshot = await db.store.read(dump);
    const records = snapshot.revisions.filter(row => row.operationRef === req.operationRef).map(row => row.record);
    const manifest = records.find(record => record.recordType === "package-manifest");
    assert.equal(manifest.basis, "intake-observed");
    assert.equal(manifest.components.length, 1);
    assert.equal(manifest.components[0].fingerprints[0].digest, digest("measured"));
    const dispositions = records.filter(record => record.recordType === "intake-disposition");
    assert.equal(dispositions.length, 1);
    assert.equal(dispositions[0].manifest.manifestRevisionId, manifest.revisionId);
    if (db.restart) Object.assign(db, await db.restart());
    const runner = inspection(entries);
    const api = peer(runner);
    assert.equal((await api.start(actor, null, req)).status, "denied");
    assert.equal((await start(api, { ...req, path: dir })).status, "conflict");
    const replay = succeeded(await start(api, req));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal(runner.calls, 0);
    assert.deepEqual(await db.store.read(dump), snapshot);
  });

  for (const changed of [false, true]) {
    await t.test("resume after cancellation with " + (changed ? "changed bytes of equal size" : "matching bytes"), async () => {
      const req = { ...request(changed ? "changed" : "same"), kind: "file" };
      const path = req.operationRef;
      await writeFile(req.path, "old");
      // Script only the inspection events. The service performs its own fresh
      // hash against this file. Archive membership is outside this fixture.
      const runner = inspection([[path, "old"]], true);
      const api = service(runner);
      const stopped = await paused(api, req, runner, () => api.cancel(req.operationRef));
      assert.equal(stopped.code, "cancelled");
      const retry = { ...req, reuse: { path, absolutePath: req.path } };
      const bytes = changed ? "new" : "old";
      if (changed) await writeFile(req.path, bytes);
      const next = inspection([[path, bytes]]);
      for (const override of [{ scannerVersion: "adapter-2" },
        { limits: { ...DEFAULT_INTAKE_LIMITS, maxCompressionRatio: 50 } }]) {
        assert.equal((await start(service(next, override), retry)).status, "conflict");
      }
      assert.equal(next.calls, 0);
      const result = succeeded(await start(peer(next), retry));
      assert.equal(result.reused, !changed);
      assert.equal(next.calls, Number(changed));
      const rows = (await db.store.read(dump)).revisions;
      const manifest = rows.find(r => r.operationRef === req.operationRef && r.record.recordType === "package-manifest");
      assert.equal(manifest.record.components[0].fingerprints[0].digest, digest(bytes));
    });
  }

  await t.test("duplicate on one service preserves the first cancellation handle", async () => {
    const req = request("local");
    const runner = inspection(entries, true);
    const api = service(runner);
    const stopped = await paused(api, req, runner, async () => {
      const duplicate = await start(api, req);
      assert.equal(runner.calls, 1);
      assert.equal(duplicate.status, "active");
      assert.equal((await api.cancel(req.operationRef)).status, "accepted");
    });
    assert.equal(stopped.code, "cancelled");
  });

  await t.test("racing claims have one inspector, takeover at expiry fences the old worker", async () => {
    const req = request("race");
    const runners = [inspection(entries, true), inspection(entries, true)];
    const workers = [service(runners[0]), peer(runners[1])];
    const initial = await db.store.read(dump);
    const pending = workers.map(api => start(api, req));
    try {
      const loser = await Promise.race([
        ...pending.map(async (p, index) => ({ result: await p, index })),
        Promise.all(runners.map(r => r.reached)).then(() => assert.fail("both workers inspected")),
      ]);
      assert.equal(loser.result.status, "active");
      const winner = 1 - loser.index;
      await Promise.race([runners[winner].reached, pending[winner].then(() => assert.fail("no inspector"))]);
      const rival = workers[loser.index];
      assert.equal((await start(rival, { ...req, path: dir })).status, "conflict");
      now = new Date(Date.parse(loser.result.expiresAt) - 1).toISOString();
      assert.deepEqual(await start(rival, req), loser.result);
      assert.equal(runners[loser.index].calls, 0);
      now = loser.result.expiresAt;
      runners[loser.index].resume();
      const takeover = succeeded(await start(rival, req));
      assert.equal(takeover.replayed, false);
      runners[winner].resume();
      assert.equal((await pending[winner]).code, "lease-lost");
      assert.deepEqual(await status(rival, req), { status: "settled", settledAt: now });
      assert.equal((await db.store.read(dump)).counts.operations, initial.counts.operations + 1);
    } finally {
      for (const runner of runners) runner.resume();
      await Promise.all(pending);
    }
  });

  await t.test("publication rollback preserves progress and permits retry", async () => {
    const req = request("rollback");
    const snapshot = await db.store.read(dump);
    const broken = interruptPublication(db.store, req.operationRef, new PersistenceError("unavailable", "rollback"), false);
    // On SQL, fail the ledger INSERT after revisions and events have been staged.
    if (db.client) await db.client.query(
      "ALTER TABLE tessera_operations ADD CONSTRAINT fail_intake CHECK (operation_ref <> 'rollback')");
    try {
      const api = service(inspection(entries), { store: db.client ? db.store : broken });
      const failure = await start(api, req);
      assert.equal(failure.status, db.client ? "failed" : "unavailable");
      assert.equal(failure.error.code, db.client ? "integrity" : "unavailable");
      if (!db.client) assert.ok(broken.interrupted);
      assert.deepEqual(await db.store.read(dump), snapshot);
      assert.equal((await status(api, req)).files.length, entries.length);
    } finally {
      if (db.client) await db.client.query("ALTER TABLE tessera_operations DROP CONSTRAINT fail_intake");
    }
    now = new Date(Date.parse(now) + 60_000).toISOString();
    succeeded(await start(peer(inspection(entries)), req));
    assert.equal((await db.store.read(dump)).counts.operations, snapshot.counts.operations + 1);
  });

  await t.test("lost commit reply recovers the pinned receipt with no second append", async () => {
    const req = request("uncertain");
    const snapshot = await db.store.read(dump);
    const lost = interruptPublication(db.store, req.operationRef, new PersistenceError("unavailable", "reply lost"), true);
    const runner = inspection(entries);
    const recovered = succeeded(await start(service(runner, { store: lost }), req));
    assert.ok(lost.interrupted);
    assert.equal(recovered.replayed, true);
    assert.deepEqual(await status(peer(runner), req), { status: "settled", settledAt: now });
    const again = succeeded(await start(peer(runner), req));
    assert.deepEqual(again.receipt, recovered.receipt);
    assert.equal(runner.calls, 1);
    assert.equal((await db.store.read(dump)).counts.operations, snapshot.counts.operations + 1);
  });
}

test("intake service on memory", t => conformance(t, "memory"));
test("intake service on PostgreSQL (PGlite)", t => conformance(t, "pglite"));
if (!process.env.TESSERA_OFFLINE_CHECK && process.env.TESSERA_PG_URL?.trim()) {
  test("intake service on live PostgreSQL", t => conformance(t, "live"));
}
