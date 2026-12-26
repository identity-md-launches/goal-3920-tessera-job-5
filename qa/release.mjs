// QA check for the release of sealed Findings (Job 5, target "release").
//
// Builtins only, on the checkout alone: no build, no dependencies, no network.
// The real release service, identity gate, authorizer, operations port, sealed
// queue and memory store are transpiled in memory and run end to end. Only
// modules that exist in the base repository and not here are replaced, by the
// small stand-ins in STUBS. The assembly tests (test/intake-release.test.mjs)
// exercise the production ones on both adapters.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const root = new URL("../src/", import.meta.url);
const dataUrl = js => "data:text/javascript;base64," + Buffer.from(js).toString("base64");
const STUBS = {
  // Sorted-key JSON: equal to RFC 8785 for the ASCII keys and integers used here.
  "persistence/jcs.ts": `import { createHash } from "node:crypto";
    export const canonicalize = v => v === null || typeof v !== "object" ? JSON.stringify(v)
      : Array.isArray(v) ? "[" + v.map(canonicalize).join(",") + "]"
      : "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}";
    export const sha256Hex = text => createHash("sha256").update(text).digest("hex");
    export const canonicalDigest = value => sha256Hex(canonicalize(value));`,
  "persistence/limits.ts": "export const checkWriteRequest = () => {}, resolveLimits = (given = {}) => given;",
  "persistence/validation.ts": "export const validateWriteSet = async () => {};",
  "persistence/discovery-memory.ts": "export const discoverMemory = () => { throw Error('unused') }, indexRevision = () => {}, memoryIndex = () => ({});",
  "contracts/canonical/index.ts": `export const DEFAULT_WORK_LIMIT = 1000;
    const check = value => value?.recordType === "finding" && value.finding?.findingId === value.findingId
      ? { valid: true, value, errors: [] } : { valid: false, errors: [] };
    export const validateFindingRecord = check, validateCanonicalRecord = check;`,
};
const loaded = new Map();
/** One data: URL per module, so every importer shares one instance. */
function load(path) {
  if (!loaded.has(path)) {
    const code = STUBS[path] ?? stripTypeScriptTypes(readFileSync(new URL(path, root), "utf8"), { mode: "transform" })
      .replace(/(\bfrom\s*)"(\.[^"]+)\.js"/g, (_, from, name) => {
        const target = new URL(name + ".ts", new URL(path, root)).href.slice(root.href.length);
        return from + JSON.stringify(load(target));
      });
    loaded.set(path, dataUrl(code));
  }
  return loaded.get(path);
}
const module = path => import(load(path));

const { createIntakeRelease } = await module("intake/release.ts");
const { createAuthorizer } = await module("persistence/authz.ts");
const { createMemoryStore } = await module("persistence/memory-store.ts");
const { PersistenceError } = await module("persistence/contracts.ts");
const state = await module("persistence/intake-state.ts");

const SEALED = "2026-03-01T10:00:00.000Z";
const BEFORE = "2026-03-04T23:59:59.999Z";
const DUE = "2026-03-05T00:00:00.000Z";
const AFTER = "2026-03-06T00:00:00.000Z";
const actor = { id: "releaser" };
const grant = { id: "release", actorId: actor.id, actions: ["intake.release"], recordTypes: "*" };
const others = { id: "others", actorId: actor.id, recordTypes: "*",
  actions: ["records.create", "records.revise", "archive.export", "archive.import", "intake.run"] };
const authorizer = createAuthorizer([grant, others]);
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const finding = n => ({ schemaVersion: "1", recordType: "finding", findingId: `urn:tessera:finding:${uuid(n)}`,
  revisionId: `urn:tessera:revision:${uuid(n)}`, finding: { findingId: `urn:tessera:finding:${uuid(n)}`, note: "SECRET" } });

async function setup(count) {
  const store = createMemoryStore();
  await store.transact(async tx => {
    for (let n = 1; n <= count; n++) await state.sealIntakeFinding(tx,
      { sealId: `seal-${n}`, operationRef: "origin", payload: finding(n), sealedAt: SEALED, releaseAt: DUE });
  });
  return store;
}
const release = (store, operationRef, at = AFTER, capability = grant) =>
  createIntakeRelease({ store, authorizer, clock: () => at }).release(actor, capability, { operationRef });
const events = store => store.read(reader => reader.listEvents(0, 100));
async function left(store) {
  let count;
  await store.transact(async tx => {
    count = (await state.consumeDueIntakeFindings(tx, { now: AFTER })).length;
    throw new Error("undo");
  }).catch(error => assert.equal(error.message, "undo"));
  return count;
}

test("before the date nothing leaves; on it exactly one does, and history names the seal time", async () => {
  const store = await setup(2);
  assert.deepEqual(await release(store, "op", BEFORE), { status: "nothing-due", operationRef: "op" });
  assert.equal(await store.read(reader => state.intakeClaim(reader, "op")), null);
  const result = await release(store, "op", DUE);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  const [event, ...rest] = await events(store);
  assert.deepEqual(rest, []);
  assert.equal(event.evidenceRef, "urn:tessera:intake-sealed-at:" + SEALED);
  assert.equal(event.at, DUE);
  const claim = await store.read(reader => state.intakeClaim(reader, "op"));
  // Independent digest of the receipt, not the module's own.
  const sorted = value => value === null || typeof value !== "object" ? value : Array.isArray(value) ? value.map(sorted)
    : Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  assert.equal(claim.receiptDigest, createHash("sha256").update(JSON.stringify(sorted(result.receipt))).digest("hex"));
  assert.equal(claim.settledAt, DUE);
  assert.equal(await left(store), 1);
});

test("without intake.release the store is never reached", async () => {
  const store = { transact() { assert.fail("reached"); }, read() { assert.fail("reached"); } };
  for (const capability of [others, null, { ...grant, id: "forged" }, {}]) {
    assert.equal((await release(store, "op", AFTER, capability)).status, "denied");
  }
});

test("concurrent releases, a lost reply and its repeats take each Finding once", async () => {
  const store = await setup(3);
  const pair = await Promise.all(["a", "b"].map(ref => release(store, ref)));
  assert.deepEqual(pair.map(result => result.status), ["succeeded", "succeeded"]);
  const lossy = { ...store, async transact(fn) { await store.transact(fn); throw new PersistenceError("unavailable", "lost"); } };
  const recovered = await release(lossy, "c");
  assert.equal(recovered.replayed, true);
  assert.equal(await left(store), 0);
  const ids = [...pair, recovered].map(result => result.receipt.revisions[0].subjectId);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(await release(store, "c"), recovered);
  assert.equal((await release(store, "d")).status, "nothing-due");
  assert.equal((await events(store)).length, 3);
});

test("a failure after every write but before COMMIT restores the seal, and errors quote nothing", async () => {
  const store = await setup(1);
  const broken = { ...store, transact: fn => store.transact(async tx => { await fn(tx); throw new Error("SECRET"); }) };
  const result = await release(broken, "op");
  assert.deepEqual(result, { status: "failed", operationRef: "op", error: { code: "internal", message: "Intake release failed" } });
  assert.deepEqual(await events(store), []);
  assert.equal(await left(store), 1);
  assert.equal((await release(store, "op")).replayed, false);
});

test("the release module exports only its service factory and evidence helper, and takes one Finding at a time", () => {
  const text = readFileSync(new URL("intake/release.ts", root), "utf8");
  assert.deepEqual([...text.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map(match => match[1]),
    ["sealedAtEvidenceRef", "createIntakeRelease"]);
  assert.match(text, /consumeDueIntakeFindings\(tx, \{ now: at, limit: 1 \}\)/);
  assert.doesNotMatch(text, /Date\.now|console\./);
});
