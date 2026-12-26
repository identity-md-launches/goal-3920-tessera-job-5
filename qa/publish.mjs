// Source-only check for intake publication. Node builtins transpile the owned
// module in memory; small ports stand in for the assembly's existing services.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const root = new URL("../src/", import.meta.url);
const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
const state = { claims: new Map(), operations: new Map(), seals: new Map() };
const clone = value => structuredClone(value);
class PersistenceError extends Error {
  constructor(code, message) { super(message); this.code = code; this.status = ({ denied: "denied", conflict: "conflict", "operation-ref-reused": "conflict", "limit-exceeded": "invalid", incomplete: "partial", internal: "failed" })[code] ?? "invalid"; }
  toInfo() { return { code: this.code, message: this.message }; }
}
const digest = value => JSON.stringify(value);
const STUBS = {
  "contracts/canonical/index.ts": "export const DEFAULT_WORK_LIMIT = 1000; export const validateFindingRecord = value => ({ valid: value?.recordType === 'finding' });",
  "persistence/contracts.ts": `export const OPERATION_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    export class PersistenceError extends Error { constructor(code, message) { super(message); this.code = code;
    this.status = ({denied:'denied', conflict:'conflict', 'operation-ref-reused':'conflict', 'limit-exceeded':'invalid', incomplete:'partial', internal:'failed'})[code] ?? 'invalid'; }
    toInfo() { return { code: this.code, message: this.message }; } }`,
  "persistence/intake-state.ts": `export const intakeClaim = async (tx, ref) => tx.data.claims.get(ref) ?? null;
    export const claimIntake = Object.assign(async () => {}, { lease: {
      assert: async (tx, input) => { const c = tx.data.claims.get(input.operationRef); if (!c || c.owner !== input.owner || c.fence !== input.fence) throw new Error('stale'); },
      settle: async (tx, input) => { const c = tx.data.claims.get(input.operationRef); c.settledAt = input.at; c.receiptDigest = input.receiptDigest; return c; },
    } });
    export const sealIntakeFinding = async (tx, row) => { tx.data.seals.set(row.sealId, row); return 'sealed'; };`,
  "persistence/jcs.ts": `export const canonicalDigest = value => JSON.stringify(value);`,
  "persistence/limits.ts": "export const resolveLimits = value => value ?? { maxRecordsPerOperation: 256 }; export const checkWriteRequest = () => {};",
  "persistence/operations.ts": `export const applyIntakeCreate = async (tx, request) => {
      const receipt = { operationRef: request.operationRef, committedAt: "2026-03-04T00:00:00.000Z", revisions: request.records.map(r => ({ subjectId: r.id })) };
      tx.data.operations.set(request.operationRef, { actorId: 'actor', capabilityId: 'cap', receipt });
      tx.data.writes.push(request); return { status: 'succeeded', operationRef: request.operationRef, replayed: false, receipt };
    };
    export const verifyOperationReceipt = async (_reader, entry) => entry.receipt;`,
  "intake/identity.ts": `export const authorizeIntakeAction = (_auth, actor, capability, _action, _at) => {
      if (actor?.id !== 'actor' || capability?.id !== 'cap') throw Error('denied'); return { actorId: 'actor', capabilityId: 'cap' };
    };
    export const canonicalIntakeRequest = (action, identity, input) => ({ action, ...identity, ...input });
    export const intakeRequestDigest = value => JSON.stringify(value);`,
};
const loaded = new Map();
function load(path) {
  if (!loaded.has(path)) {
    const source = STUBS[path] ?? stripTypeScriptTypes(readFileSync(new URL(path, root), "utf8"), { mode: "transform" })
      .replace(/(\bfrom\s*)"(\.[^"]+)\.js"/g, (_match, from, name) => {
        const target = new URL(name + ".ts", new URL(path, root)).href.slice(root.href.length);
        return from + JSON.stringify(load(target));
      });
    loaded.set(path, dataUrl(source));
  }
  return loaded.get(path);
}
const { createIntakePublication } = await import(load("intake/publication.ts"));
const actor = { id: "actor" }, capability = { id: "cap" };
const now = "2026-03-04T00:00:00.000Z";
function fakeStore() {
  const data = { claims: new Map(), operations: new Map(), seals: new Map(), writes: [] };
  return {
    data,
    async transact(fn) {
      const draft = clone(data);
      const tx = { data: draft, operation: async ref => draft.operations.get(ref) ?? null };
      const result = await fn(tx);
      data.claims = draft.claims; data.operations = draft.operations; data.seals = draft.seals; data.writes = draft.writes;
      return result;
    },
    async read(fn) { return fn({ data, operation: async ref => data.operations.get(ref) ?? null }); },
  };
}
function request(projection, extra = {}) {
  return { operationRef: "publish-1", path: "model", scannerVersion: "scan-1", policyDigest: "a".repeat(64),
    projection, owner: "worker", fence: 1, ...extra };
}
const projection = () => ({ publicRecords: [
  { recordType: "source", sourceId: "source-1" }, { recordType: "package-manifest", manifestId: "manifest-1" },
  { recordType: "intake-disposition", intakeId: "intake-1" },
], sealed: [{ releaseAt: "2026-03-06T00:00:00.000Z", payload: { recordType: "finding", findingId: "finding-1", private: "SECRET" } }], overflow: false });
function prepare(store, req) {
  const digestValue = JSON.stringify({ action: "intake.run", actorId: "actor", capabilityId: "cap", path: req.path,
    scannerVersion: req.scannerVersion, policyDigest: req.policyDigest });
  store.data.claims.set(req.operationRef, { operationRef: req.operationRef, requestDigest: digestValue, settledAt: null, owner: req.owner, fence: req.fence });
  return digestValue;
}

test("publication authorizes, seals only private findings, writes public records, then settles", async () => {
  const store = fakeStore(), req = request(projection());
  const digestValue = prepare(store, req);
  // The fake identity encoder includes the optional embargo field as null and byte count as null.
  store.data.claims.get(req.operationRef).requestDigest = JSON.stringify({ action: "intake.run", actorId: "actor", capabilityId: "cap",
    path: req.path, scannerVersion: req.scannerVersion, policyDigest: req.policyDigest, embargo: undefined, totalBytes: undefined });
  const service = createIntakePublication({ store, authorizer: {}, clock: () => now });
  const result = await service.publish(actor, capability, req);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(store.data.writes[0].records.length, 3);
  assert.equal(store.data.seals.size, 1);
  assert.equal(store.data.claims.get(req.operationRef).settledAt, now);
  assert.doesNotMatch(JSON.stringify(store.data.writes), /SECRET/);
  assert.ok(digestValue);
});

test("a stale fence rolls back and the public error omits sealed content", async () => {
  const store = fakeStore(), req = request(projection());
  prepare(store, req);
  const service = createIntakePublication({ store, authorizer: {}, clock: () => now });
  const result = await service.publish(actor, capability, { ...req, fence: 2 });
  assert.equal(result.status, "failed");
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.equal(store.data.writes.length, 0);
  assert.equal(store.data.seals.size, 0);
});

test("the source binds public writes to null heads and hard caps every projection", () => {
  const source = readFileSync(new URL("../src/intake/publication.ts", import.meta.url), "utf8");
  assert.match(source, /expectedHeads: Object\.fromEntries\(records\.map/);
  assert.match(source, /claimIntake\.lease\.assert/);
  assert.match(source, /claimIntake\.lease\.settle/);
  assert.match(source, /sealIntakeFinding/);
  assert.match(source, /applyIntakeCreate/);
  assert.match(source, /records\.length \+ given\.projection\.sealed\.length > limits\.maxRecordsPerOperation/);
});
