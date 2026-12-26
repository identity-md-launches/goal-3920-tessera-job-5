// QA check for the shared intake request/claim/replay helpers (Job 5, target "identity").
//
// Builtins only, on the checkout alone: no build, no dependencies, no network,
// no child process. src/intake/identity.ts and its persistence/contracts.ts
// dependency are transpiled in memory with the Node builtin
// `module.stripTypeScriptTypes` and imported as data: modules, exactly as the
// landed "budgets" and "claims" targets do. persistence/jcs.ts is base-only
// (Job 3) and not part of this overlay, so canonicalize/sha256Hex are
// supplied here as a real, independent implementation (sorted-key JSON plus
// node:crypto sha256) that the production module will replace one-for-one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const source = (dir, name) => readFileSync(new URL(`../src/${dir}/${name}.ts`, import.meta.url), "utf8");
const url = js => "data:text/javascript;base64," + Buffer.from(js).toString("base64");

function sortedCanonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(sortedCanonicalize).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + sortedCanonicalize(value[key])).join(",") + "}";
}
const sha256Hex = text => createHash("sha256").update(text).digest("hex");

const contractsCode = stripTypeScriptTypes(source("persistence", "contracts"), { mode: "transform" });
const contractsUrl = url(contractsCode);
const jcsUrl = url(
  "import { createHash } from \"node:crypto\";\n" +
  "export const canonicalize = " + sortedCanonicalize.toString() + ";\n" +
  "export const sha256Hex = " + sha256Hex.toString() + ";\n",
);
const authzUrl = url(
  stripTypeScriptTypes(source("persistence", "authz"), { mode: "transform" }).replace('"./contracts.js"', JSON.stringify(contractsUrl)),
);
const identityCode = stripTypeScriptTypes(source("intake", "identity"), { mode: "transform" })
  .replace('"../persistence/contracts.js"', JSON.stringify(contractsUrl))
  .replace('"../persistence/jcs.js"', JSON.stringify(jcsUrl));

const contracts = await import(contractsUrl);
const { createAuthorizer } = await import(authzUrl);
const identity = await import(url(identityCode));

const actor = { id: "intake-worker" };
const capability = { id: "intake-capability" };
const ids = { actorId: actor.id, capabilityId: capability.id };
const NOW = "2026-03-01T10:00:00.000Z";
const digest64 = "a".repeat(64);
const base = { path: "weights.safetensors", scannerVersion: "scanner-1", policyDigest: digest64 };
const fails = code => error => {
  assert.ok(error instanceof contracts.PersistenceError, error);
  assert.equal(error.code, code);
  return true;
};

test("INTAKE_ACTIONS is exactly intake.run and intake.release, and isIntakeAction is exact", () => {
  assert.deepEqual([...identity.INTAKE_ACTIONS], ["intake.run", "intake.release"]);
  for (const action of identity.INTAKE_ACTIONS) assert.equal(identity.isIntakeAction(action), true);
  for (const other of ["records.create", "archive.export", "intake.run ", "", null, 1]) {
    assert.equal(identity.isIntakeAction(other), false);
  }
});

test("a canonical request has a fixed shape and binds action, actor and capability", () => {
  const request = identity.canonicalIntakeRequest("intake.run", ids, base);
  assert.deepEqual(request, {
    action: "intake.run", actorId: actor.id, capabilityId: capability.id,
    path: base.path, embargo: null, scannerVersion: base.scannerVersion, policyDigest: base.policyDigest, totalBytes: null,
  });
  assert.ok(Object.isFrozen(request));
});

test("intakeRequestDigest is deterministic and changes with every bound field", () => {
  const request = identity.canonicalIntakeRequest("intake.run", ids, base);
  const digest = identity.intakeRequestDigest(request);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, identity.intakeRequestDigest(identity.canonicalIntakeRequest("intake.run", ids, { ...base })));
  const variants = [
    identity.canonicalIntakeRequest("intake.release", ids, base),
    identity.canonicalIntakeRequest("intake.run", { ...ids, actorId: "another-worker" }, base),
    identity.canonicalIntakeRequest("intake.run", { ...ids, capabilityId: "another-capability" }, base),
    identity.canonicalIntakeRequest("intake.run", ids, { ...base, path: "other.safetensors" }),
    identity.canonicalIntakeRequest("intake.run", ids, { ...base, scannerVersion: "scanner-2" }),
    identity.canonicalIntakeRequest("intake.run", ids, { ...base, policyDigest: "b".repeat(64) }),
    identity.canonicalIntakeRequest("intake.run", ids, { ...base, embargo: { sealId: "seal-1", releaseAt: NOW } }),
    identity.canonicalIntakeRequest("intake.run", ids, { ...base, totalBytes: 0n }),
  ];
  const digests = new Set([digest, ...variants.map(identity.intakeRequestDigest)]);
  assert.equal(digests.size, variants.length + 1, "every changed field must change the digest");
});

test("bigint totalBytes is encoded as a deterministic decimal string, never a JSON number or bigint", () => {
  for (const bytes of [0n, 1n, 2n ** 64n, 4n * 1024n ** 4n]) {
    const request = identity.canonicalIntakeRequest("intake.run", ids, { ...base, totalBytes: bytes });
    assert.equal(request.totalBytes, bytes.toString(10));
    assert.equal(typeof request.totalBytes, "string");
    // Round-trips through canonicalize (JSON.stringify) without a TypeError, unlike a raw bigint.
    assert.doesNotThrow(() => sortedCanonicalize(request));
  }
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, totalBytes: -1n }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, totalBytes: 1 }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, totalBytes: "1" }), fails("invalid-request"));
});

test("an embargo is validated, closed and order-independent; a bad one is refused", () => {
  const embargo = { sealId: "seal-1", releaseAt: NOW };
  const request = identity.canonicalIntakeRequest("intake.run", ids, { ...base, embargo });
  assert.deepEqual(request.embargo, embargo);
  assert.equal(
    identity.intakeRequestDigest(request),
    identity.intakeRequestDigest(identity.canonicalIntakeRequest("intake.run", ids, { ...base, embargo: { releaseAt: NOW, sealId: "seal-1" } })),
  );
  for (const bad of [
    { sealId: "seal-1" }, { sealId: "seal-1", releaseAt: NOW, extra: 1 },
    { sealId: "!", releaseAt: NOW }, { sealId: "seal-1", releaseAt: "not-a-time" },
    { sealId: "seal-1", releaseAt: NOW + "\n" },
  ]) {
    assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, embargo: bad }), fails("invalid-request"), JSON.stringify(bad));
  }
});

test("canonicalIntakeRequest rejects an invalid action, identity, path or unexpected field", () => {
  assert.throws(() => identity.canonicalIntakeRequest("intake.other", ids, base), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", { actorId: "!", capabilityId: capability.id }, base), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", { actorId: actor.id, capabilityId: "" }, base), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, extra: 1 }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, path: "" }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, path: "\0boot" }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, path: "x".repeat(4097) }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, scannerVersion: "" }), fails("invalid-request"));
  assert.throws(() => identity.canonicalIntakeRequest("intake.run", ids, { ...base, policyDigest: "ABCD" }), fails("invalid-request"));
});

const grant = { id: capability.id, actorId: actor.id, actions: ["intake.run"], recordTypes: "*" };
const authorizer = createAuthorizer([grant]);

test("authorizeIntakeAction denies by default and only an exact, registered grant allows real grants", () => {
  assert.throws(() => identity.authorizeIntakeAction(
    { authorize: () => ({ allowed: true, ...ids }) }, actor, capability, "intake.other", NOW,
  ), fails("denied"), "an unknown action is denied before the authorizer is ever consulted");
  let authorizeCalls = 0;
  const counting = { authorize(request) { authorizeCalls++; return authorizer.authorize(request); } };
  const got = identity.authorizeIntakeAction(counting, actor, grant, "intake.run", NOW);
  assert.deepEqual(got, ids);
  assert.equal(authorizeCalls, 1);
  assert.throws(() => identity.authorizeIntakeAction(authorizer, actor, grant, "intake.release", NOW), fails("denied"),
    "intake.run does not imply intake.release");
  assert.throws(() => identity.authorizeIntakeAction(authorizer, actor, { id: "unknown-capability" }, "intake.run", NOW), fails("denied"));
  assert.throws(() => identity.authorizeIntakeAction(authorizer, { id: "unknown-actor" }, grant, "intake.run", NOW), fails("denied"));
});

test("authorizedIntakeReplay authorizes before any ledger read, then binds digest and identity on one snapshot", async () => {
  const digest = "c".repeat(64);
  const entry = { operationRef: "op-1", requestDigest: digest, actorId: actor.id, capabilityId: capability.id };
  let reads = 0;
  const reader = { async operation(ref) { reads++; return ref === "op-1" ? entry : null; } };
  const verify = async (_reader, found) => ({ receipt: found });

  await assert.rejects(identity.authorizedIntakeReplay(
    reader, { authorize: () => ({ allowed: false, reason: "expired", message: "x" }) },
    actor, grant, "intake.run", NOW, "op-1", digest, verify,
  ), fails("denied"));
  assert.equal(reads, 0, "a denied authorization never touches the store -- even a lost-reply status check must authorize first");

  const ok = await identity.authorizedIntakeReplay(reader, authorizer, actor, grant, "intake.run", NOW, "op-1", digest, verify);
  assert.deepEqual(ok, { receipt: entry });
  assert.equal(reads, 1);

  assert.equal(
    await identity.authorizedIntakeReplay(reader, authorizer, actor, grant, "intake.run", NOW, "never-claimed", digest, verify),
    null,
    "nothing recorded yet is a safe null, not a denial or an error",
  );

  await assert.rejects(identity.authorizedIntakeReplay(
    reader, authorizer, actor, grant, "intake.run", NOW, "op-1", "d".repeat(64), verify,
  ), fails("operation-ref-reused"), "a changed request digest is a collision, caught on replay/status too");

  const otherIdentityEntry = { ...entry, actorId: "another-worker" };
  const otherReader = { async operation() { return otherIdentityEntry; } };
  await assert.rejects(identity.authorizedIntakeReplay(
    otherReader, authorizer, actor, grant, "intake.run", NOW, "op-1", digest, verify,
  ), fails("operation-ref-reused"), "a changed identity on the stored entry is a collision too");
});

test("ordinary write gates are untouched: the intake module names no records.*/archive.* action", () => {
  const recordsGrant = { id: "ordinary", actorId: actor.id, actions: ["records.create", "records.revise"], recordTypes: "*" };
  const recordsAuthorizer = createAuthorizer([recordsGrant]);
  for (const action of identity.INTAKE_ACTIONS) {
    assert.throws(() => identity.authorizeIntakeAction(recordsAuthorizer, actor, recordsGrant, action, NOW), fails("denied"),
      "a records.* grant never implies an intake action");
  }
});

test("cross-check: operations.ts shares these helpers rather than re-implementing the gate", () => {
  const operationsSource = source("persistence", "operations");
  assert.match(operationsSource, /from "\.\.\/intake\/identity\.js"/);
  assert.match(operationsSource, /authorizeIntakeAction\(/);
  assert.match(operationsSource, /authorizedIntakeReplay\(/);
  assert.doesNotMatch(operationsSource, /CAPABILITY_ACTIONS\.find/, "the inline registration check was replaced by the shared helper");
});
