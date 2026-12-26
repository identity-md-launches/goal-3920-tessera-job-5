import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const source = file => readFileSync(new URL("../src/persistence/" + file, import.meta.url), "utf8");
const hash = text => createHash("sha256").update(text).digest("hex");

test("released migration text is byte-identical to intake-final trunk", () => {
  assert.equal(hash(source("postgres/migrations.ts")), "5e0b0c7032c37e489eb500e54cd2eef5425a77a42df6665ec32054677d258df7");
});

test("an expired grant cannot reset the deadline or replace a settled receipt", async () => {
  // Only the overlay is available. Use JSON for simple claim rows in place of
  // base-only jcs.ts. The assembly tests exercise the production codec.
  const url = js => "data:text/javascript;base64," + Buffer.from(js).toString("base64");
  const compile = file => stripTypeScriptTypes(source(file), { mode: "transform" });
  const code = compile("intake-state.ts")
    .replace("./contracts.js", url(compile("contracts.ts")))
    .replace("./jcs.js", url("export const canonicalize = JSON.stringify, sha256Hex = () => { throw Error('unexpected hash') };"));
  const state = await import(url(code));
  const rows = state.emptyMemoryIntakeState();
  const tx = state.bindIntakeState({}, state.memoryIntakeBackend(() => rows, () => rows));
  const lease = state.claimIntake.lease;
  const time = ms => new Date(ms).toISOString();
  const start = { operationRef: "qa", requestDigest: hash("request"), at: time(0) };
  await state.claimIntake(tx, start);
  const old = await lease.acquire(tx, { ...start, owner: "first" });
  const end = lease.limits.maxHoldMs;
  assert.ok(end > 36 * 3600000 && Number.isSafeInteger(end));
  const at = time(end - 1);
  const next = await lease.acquire(tx, { ...start, owner: "second", at });
  assert.equal(next.lease.expiresAt, time(end));
  assert.ok(next.lease.fence > old.lease.fence);
  const input = { ...start, at, owner: "second", fence: next.lease.fence, receiptDigest: hash("result") };
  await assert.rejects(lease.settle(tx, { ...input, owner: "first", fence: old.lease.fence }), { code: "operation-ref-reused" });
  await lease.settle(tx, input);
  await assert.rejects(lease.settle(tx, { ...input, receiptDigest: hash("other") }), { code: "operation-ref-reused" });
  assert.deepEqual(await state.intakeClaim(tx, "qa"), {
    operationRef: "qa", requestDigest: start.requestDigest, claimedAt: start.at, settledAt: at, receiptDigest: input.receiptDigest,
  });
});
