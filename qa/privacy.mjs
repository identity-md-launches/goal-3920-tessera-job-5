// Run directly on the offline overlay. The full service and CLI tests live in
// test/intake-privacy.test.mjs and use the vendored dependencies on assembly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const data = source => "data:text/javascript;base64," + Buffer.from(source).toString("base64");

// Only base-only dependencies are substituted. No public records are written
// here, so fail on discovery/index use. These fixed opaque test objects only
// need stable serialization for the seal digest.
const jcs = data(`
  import { createHash } from "node:crypto";
  export const canonicalize = JSON.stringify;
  export const sha256Hex = value => createHash("sha256").update(value).digest("hex");
  export const canonicalDigest = value => sha256Hex(canonicalize(value));
`);
const index = data(`
  export const memoryIndex = () => ({});
  export function discoverMemory() { throw Error("unexpected discovery"); }
  export const indexRevision = discoverMemory;
`);
function moduleUrl(path, imports = {}) {
  const source = readFileSync(new URL(`../src/${path}.ts`, import.meta.url), "utf8");
  let js = stripTypeScriptTypes(source, { mode: "transform" });
  for (const [specifier, url] of Object.entries(imports)) {
    js = js.replaceAll(JSON.stringify(specifier), JSON.stringify(url));
  }
  return data(js);
}
const contracts = moduleUrl("persistence/contracts");
const deps = { "./contracts.js": contracts, "./jcs.js": jcs };
const state = moduleUrl("persistence/intake-state", deps);
const { sealIntakeFinding, consumeDueIntakeFindings } = await import(state);
const { createMemoryStore } = await import(moduleUrl("persistence/memory-store", {
  ...deps, "./intake-state.js": state, "./discovery-memory.js": index,
}));
const { createAuthorizer } = await import(moduleUrl("persistence/authz", deps));
const { authorizeIntakeAction } = await import(moduleUrl("intake/identity", {
  "../persistence/contracts.js": contracts, "../persistence/jcs.js": jcs,
}));

const due = "2028-05-02T00:00:00.000Z";
const early = "2028-05-01T23:59:59.999Z";
const late = "2028-05-02T00:00:00.001Z";

test("release requires its own current capability, even for an intake operator", () => {
  const actor = { id: "operator" };
  const run = { id: "run", actorId: actor.id, recordTypes: "*", actions: ["intake.run", "records.create", "archive.export"] };
  const release = { ...run, id: "release", actions: ["intake.release"], expiresAt: late };
  const auth = createAuthorizer([run, release]);
  const authorize = (cap, at) => authorizeIntakeAction(auth, actor, cap, "intake.release", at);
  for (const cap of [null, run, { id: "unknown" }]) assert.throws(() => authorize(cap, due), { code: "denied" });
  assert.deepEqual(authorize(release, due), { actorId: actor.id, capabilityId: release.id });
  assert.throws(() => authorize(release, late), { code: "denied" });
});

test("sealed rows stay off public storage and require a committed writer to consume once", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const first = { operationRef: "scan-a", sealId: "seal-a", payload: { detail: "private-a" }, sealedAt: early, releaseAt: due };
  const second = { operationRef: "scan-b", sealId: "seal-b", payload: { detail: "private-b" }, sealedAt: early, releaseAt: late };
  const take = now => store.transact(tx => consumeDueIntakeFindings(tx, { now }));
  async function checkPublic(reader) {
    assert.deepEqual(await reader.counts(), { subjects: 0, events: 0, operations: 0, revisions: 0 });
    for (const list of ["listRevisions", "listEvents", "listOperations"]) assert.deepEqual(await reader[list](0, 10), []);
    for (const row of [first, second]) {
      assert.equal(await reader.head(row.sealId), null);
      assert.equal(await reader.operation(row.operationRef), null);
    }
    assert.doesNotMatch(Object.keys(reader).join(" "), /seal|embargo|queue|consume/i);
    await assert.rejects(consumeDueIntakeFindings(reader, { now: late }), { code: "invalid-request" });
  }
  await store.transact(async tx => {
    for (const row of [second, first]) assert.equal(await sealIntakeFinding(tx, row), "sealed");
  });
  await store.read(checkPublic);
  assert.deepEqual(await take(early), []);
  const rollback = new Error("rollback");
  await assert.rejects(store.transact(async tx => {
    assert.deepEqual(await consumeDueIntakeFindings(tx, { now: due }), [first]);
    throw rollback;
  }), error => error === rollback);
  assert.deepEqual(await take(due), [first]);
  assert.equal(await store.transact(tx => sealIntakeFinding(tx, first)), "existing");
  assert.deepEqual(await take(due), []);
  assert.deepEqual(await take(late), [second]);
  assert.deepEqual(await take(late), []);
  await store.read(checkPublic);
});
