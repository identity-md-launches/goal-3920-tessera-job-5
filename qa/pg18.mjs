// Offline evidence checks only. The live run uses the fetched bundle in scratch.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url));
const sha256 = data => createHash("sha256").update(data).digest("hex");
const evidence = JSON.parse(read("qa/pg18.json"));
const freeze = JSON.parse(read("qa/freeze.json"));

test("PostgreSQL 18 evidence identifies the delivered freeze and its prerequisite", () => {
  for (const key of ["parent", "parentTree", "commit", "tree"]) {
    assert.match(evidence[key], /^[a-f0-9]{40}$/);
    assert.equal(evidence[key], freeze[key], key);
  }
  assert.equal(evidence.overlayTree, freeze.tree);
  const sums = read("delivery/SHA256SUMS").toString().trim().split(/\r?\n/);
  const bundle = read("delivery/Tessera.bundle");
  const patch = read("delivery/Tessera.patch");
  for (const [file, bytes] of [["Tessera.bundle", bundle], ["Tessera.patch", patch]]) {
    const hash = sha256(bytes);
    assert.equal(hash, freeze.digests[file]);
    assert.ok(sums.includes(hash + "  " + file));
  }
  const header = bundle.subarray(0, bundle.indexOf("\n\n")).toString().split("\n");
  assert.ok(header.some(line => line.startsWith("-" + evidence.parent + " ")));
  assert.ok(header.includes(evidence.commit + " " + freeze.ref));
  assert.ok(patch.toString().startsWith("From " + evidence.commit + " "));
});

test("recorded suites match the frozen runner and intake overlay", () => {
  const runner = "scripts/test-postgres.mjs";
  const suites = [...read(runner).toString().matchAll(/"(test\/[^"]+\.test\.mjs)"/g)].map(m => m[1]);
  assert.deepEqual(Object.keys(evidence.suites), suites);
  for (const path of [runner, ...suites.filter(p => p.startsWith("test/intake-"))]) {
    assert.equal(sha256(read(path)), evidence.overlaySha256[path], path);
  }
});

test("live coverage, mixed backend totals and schema cleanup reconcile", () => {
  assert.equal(evidence.serverVersion, "18.7");
  assert.equal(evidence.command, "npm run test:postgres");
  const totals = { live: 0, pglite: 0, memory: 0, independent: 0 };
  for (const [path, counts] of Object.entries(evidence.suites)) {
    assert.ok(counts.live > 0, path);
    for (const [kind, n] of Object.entries(counts)) {
      assert.ok(Object.hasOwn(totals, kind) && Number.isSafeInteger(n) && n >= 0);
      totals[kind] += n;
    }
  }
  assert.deepEqual(totals, evidence.counts);
  const privateSuite = "test/intake-private.test.mjs";
  const shared = read(privateSuite).toString().match(/^  it\("/gm).length;
  assert.deepEqual(evidence.suites[privateSuite], {
    live: shared, memory: shared + 1, pglite: shared + 5, independent: 1,
  });
  assert.deepEqual(evidence.suites["test/intake-privacy.test.mjs"], {
    live: 1, memory: 1, pglite: 1,
  });
  assert.equal(Object.values(totals).reduce((a, b) => a + b), evidence.tests);
  for (const run of [evidence, evidence.focused]) {
    assert.equal(run.exitCode, 0);
    assert.ok(run.tests > 0);
    assert.equal(run.passed, run.tests);
    for (const key of ["failed", "skipped", "cancelled", "todo"]) assert.equal(run[key], 0);
  }
  const { before, after, stopExitCode } = evidence.cleanup;
  assert.ok(before.includes("public"));
  assert.ok(!before.some(name => name.startsWith("tessera_test_")));
  assert.deepEqual(after, before);
  assert.equal(stopExitCode, 0);
});
