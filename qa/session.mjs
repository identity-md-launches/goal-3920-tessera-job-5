// QA check for the inspection session (Job 5, target "session").
// Builtins only, on the checkout alone. Runs the focused suite and cross-checks
// invariants of src/intake/session.ts against the file itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "../test/intake-session.test.mjs";

const text = readFileSync(new URL("../src/intake/session.ts", import.meta.url), "utf8");

test("session.ts never loads, runs or spawns anything itself", () => {
  for (const banned of ["child_process", "node:vm", "worker_threads", "eval(", "new Function", "require(", "process.env"]) {
    assert.ok(!text.includes(banned), banned);
  }
  const imports = [...text.matchAll(/from "([^"]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(imports, ["../persistence/intake-state.js", "../persistence/jcs.js", "./policy.js", "./ports.js"]);
});

test("every lease write carries the holder's fence and the trusted time", () => {
  const writes = [...text.matchAll(/lease\(\)\.(renew|recordProgress|saveCheckpoint|assert|relinquish)\(tx, \{\s*\.\.\.fenced, at/g)];
  const calls = [...text.matchAll(/lease\(\)\.(renew|recordProgress|saveCheckpoint|assert|relinquish)\(/g)];
  assert.equal(writes.length, calls.length);
  assert.ok(calls.length >= 5);
  assert.ok(!text.includes("lease().settle(") && !text.includes("settleIntake("), "the session never settles");
  assert.ok(!text.includes("Date.now().toISOString") && !text.includes("new Date()"), "store time comes from deps.now only");
});
