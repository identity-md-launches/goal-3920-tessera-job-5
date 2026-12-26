// QA check for the assembled intake service (Job 5, target "service").
//
// Builtins only, on the checkout alone: no build, no dependencies, no network.
// The real service, identity gate, session, authorizer, intake-state and
// persistence contracts are transpiled in memory with Node's own
// `module.stripTypeScriptTypes` and imported as data: modules, exactly as the
// landed "session" and "release" checks do. The service's own peers that this
// target does not own -- publication, release, projection and the process
// runner -- are replaced by small, test-controlled stand-ins so this file
// exercises service.ts's own composition: authorization ordering, the replay
// fast path, session wiring and cancellation, never their internals.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const root = new URL("../src/", import.meta.url);
const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
const sha = text => createHash("sha256").update(text).digest("hex");

function sortedCanonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(sortedCanonicalize).join(",") + "]";
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + sortedCanonicalize(value[k])).join(",") + "}";
}

// Calls service.ts makes on its three unowned peers, captured for assertions.
const calls = { publish: [], release: [], runnerRun: 0 };

const STUBS = {
  "persistence/jcs.ts": `import { createHash } from "node:crypto";
    export const canonicalize = ${sortedCanonicalize.toString()};
    export const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");
    export const canonicalDigest = (v) => sha256Hex(canonicalize(v));`,
  "persistence/operations.ts": `export const verifyOperationReceipt = async (_reader, entry) => entry.receipt;`,
  "intake/process.ts": `export function defaultInspectionBudgets(policy) {
      return { timeMs: policy.time.maxMs, inactivityMs: policy.inactivity.maxMs, heapBytes: BigInt(policy.heap.maxMs), maxConcurrency: policy.maxConcurrency };
    }
    export function createProcessIsolationRunner() {
      return { run: async () => ({ profile: "process", outcome: "refused", code: "runtime-unavailable" }) };
    }`,
  "intake/projection.ts": `export function projectIntake(input) {
      return { publicRecords: [
        { recordType: "source", sourceId: "source-1" },
        { recordType: "package-manifest", manifestId: "manifest-1" },
        { recordType: "intake-disposition", intakeId: "intake-1" },
      ], sealed: [], overflow: false, _input: input };
    }`,
  "intake/publication.ts": `export function createIntakePublication(options) {
      return { async publish(actor, capability, request) {
        globalThis.__qaService.calls.publish.push({ actor, capability, request });
        const hook = globalThis.__qaService.publish;
        if (hook) return hook(actor, capability, request);
        const receipt = { operationRef: request.operationRef, committedAt: "2026-04-01T00:00:00.000Z",
          revisions: request.projection.publicRecords.map(r => ({ subjectId: r.sourceId ?? r.manifestId ?? r.intakeId ?? r.findingId })) };
        return { status: "succeeded", operationRef: request.operationRef, replayed: false, receipt };
      } };
    }`,
  "intake/release.ts": `export function createIntakeRelease(options) {
      return { async release(actor, capability, request) {
        globalThis.__qaService.calls.release.push({ actor, capability, request });
        return { status: "nothing-due", operationRef: request?.operationRef ?? null };
      } };
    }`,
};

const loaded = new Map();
function load(path) {
  if (!loaded.has(path)) {
    const code = STUBS[path] ?? stripTypeScriptTypes(readFileSync(new URL(path, root), "utf8"), { mode: "transform" })
      .replace(/(\bfrom\s*)"(\.[^"]+)\.js"/g, (_match, from, name) => {
        const target = new URL(name + ".ts", new URL(path, root)).href.slice(root.href.length);
        return from + JSON.stringify(load(target));
      });
    loaded.set(path, dataUrl(code));
  }
  return loaded.get(path);
}
const module = path => import(load(path));

const { createIntakeService, intakePolicyDigest } = await module("intake/service.ts");
const { createAuthorizer } = await module("persistence/authz.ts");
const { DEFAULT_INTAKE_LIMITS } = await module("intake/policy.ts");

// ---------------------------------------------------------------------------
// A minimal store: the real intake-state backend over an in-memory snapshot,
// plus a tiny ledger map for authorizedIntakeReplay's reader.operation lookup.
// ---------------------------------------------------------------------------
const state = await module("persistence/intake-state.ts");

function createStore() {
  let current = state.emptyMemoryIntakeState();
  let operations = new Map();
  const readerOf = (ops) => state.bindIntakeState(
    { operation: async (ref) => ops.get(ref) ?? null },
    state.memoryIntakeBackend(() => current),
  );
  async function transact(fn) {
    let staged = null, stagedOps = null, open = true;
    const read = () => { if (!open) throw new Error("ended"); return staged ?? current; };
    const write = () => { if (!open) throw new Error("ended"); return staged ??= state.copyMemoryIntakeState(current); };
    const tx = state.bindIntakeState({
      operation: async (ref) => (stagedOps ?? operations).get(ref) ?? null,
      recordOperation(ref, entry) { stagedOps ??= new Map(operations); stagedOps.set(ref, entry); },
    }, state.memoryIntakeBackend(read, write));
    try {
      const value = await fn(tx);
      await state.intakeCallsSettled(tx);
      if (staged !== null) current = staged;
      if (stagedOps !== null) operations = stagedOps;
      return value;
    } finally { open = false; }
  }
  async function read(fn) { return fn(readerOf(operations)); }
  return { transact, read, seedOperation: (ref, entry) => operations.set(ref, entry) };
}

const actor = { id: "worker" };
// The default authorizer's grant handle is the exact object a caller presents: one shared reference, as a host would hold it.
const capability = { id: "run", actorId: actor.id, actions: ["intake.run", "intake.release"], recordTypes: "*" };
const authorizer = createAuthorizer([capability]);
const AT = "2026-04-01T00:00:00.000Z";
const LIMITS = DEFAULT_INTAKE_LIMITS;
const policyDigest = intakePolicyDigest(LIMITS);

function freshQaState() {
  globalThis.__qaService = { calls: { publish: [], release: [] } };
  return globalThis.__qaService;
}

function makeService(extra = {}) {
  return createIntakeService({
    store: createStore(), authorizer, clock: () => AT, scannerVersion: "scanner-1", owner: "worker-a",
    limits: LIMITS, ...extra,
  });
}

test("intakePolicyDigest is a 64-character lowercase hex digest, stable for equal limits", () => {
  assert.match(policyDigest, /^[0-9a-f]{64}$/);
  assert.equal(policyDigest, intakePolicyDigest(LIMITS));
  assert.notEqual(policyDigest, intakePolicyDigest({ ...LIMITS, maxConcurrency: LIMITS.maxConcurrency + 1 }));
});

test("without a grant, start is denied and nothing beyond the request is touched", async () => {
  freshQaState();
  let runnerCalls = 0;
  const store = createStore();
  const originalTransact = store.transact, originalRead = store.read;
  store.transact = (...args) => { runnerCalls++; return originalTransact(...args); };
  store.read = (...args) => { runnerCalls++; return originalRead(...args); };
  const runner = { run: async () => { throw new Error("must not run"); } };
  const service = createIntakeService({
    store, authorizer: createAuthorizer([]), clock: () => AT, scannerVersion: "scanner-1", owner: "worker-a",
    limits: LIMITS, runner,
  });
  const result = await service.start(actor, capability, { operationRef: "op-denied", path: "/in/model", kind: "directory" });
  assert.equal(result.status, "denied", JSON.stringify(result));
  assert.equal(runnerCalls, 0, "authorization happens before any store access");
  assert.deepEqual(globalThis.__qaService.calls.publish, []);
});

test("a completed, observed inspection is published and its profile/reuse reported", async () => {
  const qa = freshQaState();
  let runnerCalls = 0;
  const runner = { run: async (job, onEvent) => {
    runnerCalls++;
    await onEvent({ type: "file", file: { path: "weights.bin", size: 4, sha256: sha("body"), findings: [], incomplete: false } });
    await onEvent({ type: "end", outcome: "observed" });
    return { profile: "process", outcome: "completed", value: { outcome: "observed" } };
  } };
  const service = makeService({ runner });
  const result = await service.start(actor, capability, { operationRef: "op-1", path: "/in/model", kind: "directory" });
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.replayed, false);
  assert.equal(result.profile, "process");
  assert.equal(runnerCalls, 1);
  assert.equal(qa.calls.publish.length, 1);
  assert.equal(qa.calls.publish[0].request.scannerVersion, "scanner-1");
  assert.equal(qa.calls.publish[0].request.policyDigest, policyDigest);
  assert.equal(qa.calls.publish[0].request.projection._input.outcome, "observed");
  assert.equal((await service.cancel("op-1")).status, "not-running");
});

test("a durable receipt is replayed without ever invoking the runner again", async () => {
  freshQaState();
  const store = createStore();
  let runnerCalls = 0;
  const runner = { run: async () => { runnerCalls++; throw new Error("must not run"); } };
  const service = createIntakeService({
    store, authorizer, clock: () => AT, scannerVersion: "scanner-1", owner: "worker-a", limits: LIMITS, runner,
  });
  const given = { path: "/in/model", scannerVersion: "scanner-1", policyDigest };
  // Seed a committed operation matching exactly the digest `start` will compute.
  const { canonicalIntakeRequest, intakeRequestDigest } = await module("intake/identity.ts");
  const canonical = canonicalIntakeRequest("intake.run", { actorId: actor.id, capabilityId: capability.id }, given);
  const digest = intakeRequestDigest(canonical);
  const receipt = { operationRef: "op-replay", committedAt: AT, revisions: [{ subjectId: "source-1" }] };
  await store.transact(async (tx) => {
    const { claimIntake, settleIntake } = state;
    await claimIntake(tx, { operationRef: "op-replay", requestDigest: digest, at: AT });
    await settleIntake(tx, { operationRef: "op-replay", requestDigest: digest, at: AT, receiptDigest: sha(JSON.stringify(receipt)) });
  });
  store.seedOperation("op-replay", { actorId: actor.id, capabilityId: capability.id, requestDigest: digest, receipt });
  const result = await service.start(actor, capability, { operationRef: "op-replay", path: "/in/model", kind: "directory" });
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.replayed, true);
  assert.deepEqual(result.receipt, receipt);
  assert.equal(runnerCalls, 0);
});

test("cancel aborts a run in progress and the service reports it, not the store", async () => {
  freshQaState();
  let aborted = false;
  const runner = { run: async (job) => {
    await new Promise((resolve) => job.cancellation.addEventListener("abort", resolve, { once: true }));
    aborted = job.cancellation.aborted;
    return { profile: "process", outcome: "cancelled", code: "cancelled" };
  } };
  const service = makeService({ runner });
  const pending = service.start(actor, capability, { operationRef: "op-cancel", path: "/in/model", kind: "directory" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await service.cancel("op-cancel")).status, "accepted");
  const result = await pending;
  assert.ok(aborted);
  assert.deepEqual(result, { status: "running-failed", code: "cancelled", operationRef: "op-cancel" });
  assert.equal((await service.cancel("op-cancel")).status, "not-running");
});

test("status reports unknown for an unseen reference and active progress for a running one", async () => {
  freshQaState();
  const store = createStore();
  const service = createIntakeService({
    store, authorizer, clock: () => AT, scannerVersion: "scanner-1", owner: "worker-a", limits: LIMITS,
    runner: { run: async (job, onEvent) => {
      await onEvent({ type: "progress", path: "a.bin", bytesRead: 1, declaredBytes: 2, phase: "hashing" });
      await new Promise((resolve) => job.cancellation.addEventListener("abort", resolve, { once: true }));
      return { profile: "process", outcome: "cancelled", code: "cancelled" };
    } },
  });
  const req = { operationRef: "op-status", path: "/in/model", scannerVersion: "scanner-1", policyDigest };
  assert.deepEqual(await service.status(actor, capability, req), { status: "unknown" });
  const pending = service.start(actor, capability, { operationRef: "op-status", path: "/in/model", kind: "directory" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const live = await service.status(actor, capability, req);
  assert.equal(live.status, "active");
  assert.ok(live.files.some((f) => f.path === "a.bin"));
  assert.equal((await service.cancel("op-status")).status, "accepted");
  await pending;
});

test("release forwards unchanged to the release capability", async () => {
  const qa = freshQaState();
  const service = makeService();
  const result = await service.release(actor, capability, { operationRef: "rel-1" });
  assert.equal(result.status, "nothing-due");
  assert.equal(qa.calls.release.length, 1);
  assert.equal(qa.calls.release[0].request.operationRef, "rel-1");
});

test("the service module authorizes before it ever reaches the store, and the public entry exports no internals", () => {
  const text = readFileSync(new URL("../src/intake/service.ts", import.meta.url), "utf8");
  const authorizeAt = text.indexOf('authorizeIntakeAction(bound.authorizer, actor, capability, "intake.run", at)');
  const firstStoreRead = text.indexOf("bound.store.read");
  assert.ok(authorizeAt >= 0 && authorizeAt < firstStoreRead, "authorization precedes the first store read");
  const indexText = readFileSync(new URL("../src/intake/index.ts", import.meta.url), "utf8");
  assert.match(indexText, /export\s*\{[\s\S]*createIntakeService[\s\S]*\}\s*from "\.\/service\.js"/);
  for (const internal of ["createIntakePublication", "createIntakeRelease", "runIntakeSession", "authorizeIntakeAction", "projectIntake"]) {
    assert.ok(!indexText.includes(internal), `index.ts must not export ${internal}`);
  }
});
