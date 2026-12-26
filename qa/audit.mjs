import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

// Load just the source modules under review. No dist, compiler install or base checkout required.
const sources = new Set([
  "intake/policy", "intake/paths", "intake/process-protocol",
  "persistence/contracts", "persistence/authz",
].map(name => new URL(`../src/${name}.js`, import.meta.url).href));

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".")) {
      const url = new URL(specifier, context.parentURL).href;
      if (sources.has(url)) return { url, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!sources.has(url)) return next(url, context);
    const ts = readFileSync(new URL(url.replace(/\.js$/, ".ts")), "utf8");
    const source = stripTypeScriptTypes(ts, { mode: "transform" });
    return { format: "module", source, shortCircuit: true };
  },
});
const { DEFAULT_INTAKE_LIMITS: limits, createPackageAccounting, evaluateTimeBudgetMs } =
  await import("../src/intake/policy.js");
const { PathRegistry, validateEntryPath } = await import("../src/intake/paths.js");
const wire = await import("../src/intake/process-protocol.js");
const { createAuthorizer } = await import("../src/persistence/authz.js");
hooks.deregister();

const progress = (path, declaredBytes, bytesRead = 0, phase = "hashing") =>
  ({ type: "progress", path, declaredBytes, bytesRead, phase });

test("default package fits the deadline and survives the parent to child JSON boundary", () => {
  const encoded = JSON.parse(JSON.stringify(wire.encodeIntakeLimits(limits)));
  const child = wire.decodeIntakeLimits(encoded);
  assert.deepEqual(child, limits);
  assert.ok(child.maxFileBytes >= 2n ** 40n);
  assert.ok(child.maxPackageBytes >= 4n * 2n ** 40n);
  const { baseMs, bytesPerMs, maxMs } = child.time;
  const required = baseMs + Number((child.maxPackageBytes + bytesPerMs - 1n) / bytesPerMs);
  assert.ok(required <= maxMs);
  assert.equal(evaluateTimeBudgetMs(child.time, child.maxPackageBytes), required);
  assert.throws(() => wire.decodeIntakeLimits({ ...encoded, maxFileBytes: Number(child.maxFileBytes) }));
});

test("declared and streamed package counters reject the first excess byte independently", () => {
  const ledger = createPackageAccounting(limits);
  for (let left = limits.maxPackageBytes; left > 0n; left -= limits.maxFileBytes) {
    const size = left < limits.maxFileBytes ? left : limits.maxFileBytes;
    ledger.addEntry({ path: String(left), declaredBytes: size });
    ledger.addActualBytes(size);
  }
  assert.throws(() => ledger.addEntry({ path: "extra", declaredBytes: 1n }), { code: "intake/package-too-large" });
  assert.throws(() => ledger.addActualBytes(1n), { code: "intake/package-too-large" });
  assert.equal(ledger.totalDeclaredBytes, limits.maxPackageBytes);
  assert.equal(ledger.totalActualBytes, limits.maxPackageBytes);
});

test("the child can report only the canonical name used for collision checks", () => {
  const paths = new PathRegistry();
  const raw = "weights/e\u0301.pkl";
  const entry = validateEntryPath(limits, raw);
  paths.register(entry);
  assert.equal(entry.normalized, "weights/é.pkl");
  assert.throws(() => paths.register(validateEntryPath(limits, entry.normalized)), { code: "intake/path-collision" });
  for (const path of [raw, "../x", "/x", "weights/../x"]) {
    assert.throws(() => wire.normalizeInspectionEvent(progress(path, 1), limits), wire.InspectionProtocolError);
  }
  assert.equal(wire.normalizeInspectionEvent(progress(entry.normalized, 1), limits).path, entry.normalized);
});

test("overlapping scanner progress cannot increase the byte budget twice or finish a partial file", () => {
  const seq = new wire.InspectionSequence(limits);
  const accept = event => seq.accept(wire.normalizeInspectionEvent(event, limits));
  assert.equal(accept(progress("a.pkl", 12, 9)).bytes, 9);
  assert.equal(accept(progress("a.pkl", 12, 7, "pickle-scan")).bytes, 0);
  assert.equal(accept(progress("a.pkl", 12, 11, "pickle-scan")).bytes, 2);
  assert.throws(() => accept({ type: "end", outcome: "observed" }), wire.InspectionProtocolError);
});

test("a run grant cannot release a seal, survive expiry or be recreated by copying fields", () => {
  const actor = { id: "reviewer" };
  const capability = { id: "run", actorId: actor.id, recordTypes: "*", actions: ["intake.run"],
    expiresAt: "2026-03-02T00:00:00.000Z" };
  const auth = createAuthorizer([capability]);
  const request = { actor, capability, action: "intake.run", targets: [], at: "2026-03-01T00:00:00.000Z" };
  assert.equal(auth.authorize(request).allowed, true);
  for (const patch of [{ action: "intake.release" }, { capability: { ...capability } }, { at: capability.expiresAt }]) {
    assert.equal(auth.authorize({ ...request, ...patch }).allowed, false);
  }
});
