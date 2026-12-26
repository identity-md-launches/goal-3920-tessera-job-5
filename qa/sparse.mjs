// Check for target "sparse":   node --test qa/sparse.mjs   (repository root; Node built-ins only)
//
// 1. Cross-checks the recorded evidence in qa/sparse.json against the files:
//    the bounds equal those the suite asserts, every recorded hash is recomputed
//    here from the marker layout without the suite's helpers, the sizes reach
//    1 GiB, the peaks are flat and the three mid-read mutations were rejected.
// 2. Runs test/intake-sparse.test.mjs live (the real service and process child
//    on sparse files up to 1 GiB), requires every test to pass and none to be
//    skipped, and checks the fresh measurements against the same invariants.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MARKER = Buffer.from("TESSERA-SPARSE-1");
const recorded = JSON.parse(readFileSync(path.join(ROOT, "qa/sparse.json"), "utf8"));
const suiteText = readFileSync(path.join(ROOT, "test/intake-sparse.test.mjs"), "utf8");

function markerHash(size) {
  const hash = createHash("sha256").update(MARKER);
  const zeros = Buffer.alloc(MiB);
  let left = size - 2 * MARKER.length;
  while (left >= MiB) { hash.update(zeros); left -= MiB; }
  if (left > 0) hash.update(zeros.subarray(0, left));
  return hash.update(MARKER).digest("hex");
}

function checkEvidence(ev, bounds) {
  const sizes = ev.runs.map((r) => r.bytes);
  assert.ok(sizes.length >= 3, "at least three sizes");
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] > sizes[i - 1], "sizes increase");
  assert.ok(sizes.at(-1) >= GiB, "largest measured size is at least 1 GiB");
  for (const run of ev.runs) {
    assert.equal(run.sha256, run.independentStreamSha256);
    assert.equal(run.sha256, markerHash(run.bytes), `hash of ${run.bytes} recomputed by qa`);
    assert.ok(run.allocatedBytes < run.bytes / 64, "input really is sparse");
    assert.ok(run.child.samples > 0);
    assert.ok(run.child.heapUsedPeak > 0 && run.child.heapUsedPeak <= bounds.childHeapUsedMax);
    assert.ok(run.child.externalPeak > 0 && run.child.externalPeak <= bounds.childExternalMax);
    assert.ok(run.child.heapTotalPeak <= recorded.heapCapBytes);
    assert.ok(run.parent.rssGrowth <= bounds.parentRssGrowthMax);
  }
  const [a, b] = [ev.runs[0].child, ev.runs.at(-1).child];
  assert.ok(b.heapUsedPeak - a.heapUsedPeak <= bounds.childHeapUsedGrowthMax, "heapUsed flat");
  assert.ok(b.externalPeak - a.externalPeak <= bounds.childExternalGrowthMax, "external flat");
  assert.deepEqual(ev.mutations.map((m) => m.mutation).sort(), ["overwrite", "replacement", "truncation"]);
  for (const m of ev.mutations) {
    assert.equal(m.outcome, "rejected");
    assert.equal(m.reasonCode, "intake/input-changed");
    assert.ok(m.mutatedAtBytesRead > 0 && m.mutatedAtBytesRead < m.bytes, "mutated mid-read");
  }
  assert.equal(ev.progress.bytesTotal, sizes.at(-1));
  assert.ok(ev.progress.distinctBytesDone.some((n) => n > 0 && n < sizes.at(-1)), "mid-file progress in status");
}

test("recorded evidence is complete, consistent with the suite and with recomputed hashes", () => {
  const b = recorded.bounds;
  for (const [key, mib] of Object.entries({ childHeapUsedMax: 24, childExternalMax: 48, childHeapUsedGrowthMax: 4, childExternalGrowthMax: 8, parentRssGrowthMax: 128 })) {
    assert.equal(b[key], mib * MiB, key);
    assert.match(suiteText, new RegExp(`${key}: ${mib} \\* MiB`), `suite asserts ${key}`);
  }
  assert.match(suiteText, /HEAP_CAP_BYTES = 64 \* MiB/);
  assert.equal(recorded.heapCapBytes, 64 * MiB);
  assert.match(recorded.method.extrapolation, /^none/);
  for (const key of ["service", "input", "heapCap", "childMemory", "parentMemory", "hashes", "progress", "mutations"]) {
    assert.equal(typeof recorded.method[key], "string", key);
  }
  checkEvidence(recorded, b);
});

test("the streaming suite passes live and its fresh measurements hold the same bounds", () => {
  mkdirSync(path.join(ROOT, "test", "scratch"), { recursive: true });
  const dir = mkdtempSync(path.join(ROOT, "test", "scratch", "qa-sparse-"));
  try {
    const out = path.join(dir, "evidence.json");
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/intake-sparse.test.mjs"], {
      cwd: ROOT, encoding: "utf8", timeout: 300_000, env: (({ NODE_TEST_CONTEXT: _ignored, ...rest }) => ({ ...rest, TESSERA_SPARSE_EVIDENCE: out }))(process.env),
    });
    assert.equal(run.status, 0, run.stdout.slice(-3000) + run.stderr.slice(-1000));
    assert.match(run.stdout, /^# pass 4$/m);
    assert.match(run.stdout, /^# fail 0$/m);
    assert.match(run.stdout, /^# skipped 0$/m);
    checkEvidence(JSON.parse(readFileSync(out, "utf8")), recorded.bounds);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const left = readdirSync(path.join(ROOT, "test", "scratch")).filter((n) => n.startsWith("tessera-sparse-"));
  assert.deepEqual(left, [], "suite removed its overlay and inputs");
});
