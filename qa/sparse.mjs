// Offline, Node-builtins-only evidence cross-check, including on a delta-only
// worker checkout. Does not claim to rerun service integration: run
// node --test test/intake-sparse.test.mjs on the full installed assembly for that.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expectedSparseSha256, streamSha256, writeSparse } from "../test/support/intake-sparse.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MARKER = Buffer.from("TESSERA-SPARSE-1");
const recorded = JSON.parse(readFileSync(path.join(ROOT, "qa/sparse.json"), "utf8"));
const suiteText = readFileSync(path.join(ROOT, "test/intake-sparse.test.mjs"), "utf8");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// Separate implementation from both the intake hash and the suite's fs stream.
function markerHash(size) {
  const hash = createHash("sha256").update(MARKER);
  const zeros = Buffer.alloc(MiB);
  let left = size - 2 * MARKER.length;
  while (left >= MiB) { hash.update(zeros); left -= MiB; }
  if (left > 0) hash.update(zeros.subarray(0, left));
  return hash.update(MARKER).digest("hex");
}

function nonnegative(n, label) {
  assert.ok(Number.isSafeInteger(n) && n >= 0, `${label}: finite nonnegative integer`);
}

test("recorded streaming measurements match independent hashes and fixed flat bounds", () => {
  const sizes = recorded.runs.map(r => r.bytes);
  assert.deepEqual(sizes, [64 * MiB, 256 * MiB, GiB]);
  const bounds = recorded.bounds;
  for (const [key, mib] of Object.entries({ childHeapUsedMax: 24, childExternalMax: 48,
    childHeapUsedGrowthMax: 4, childExternalGrowthMax: 8, parentRssGrowthMax: 128 })) {
    assert.equal(bounds[key], mib * MiB, key);
    assert.match(suiteText, new RegExp(`${key}: ${mib} \\* MiB`), `suite asserts ${key}`);
  }
  assert.match(suiteText, /HEAP_CAP_BYTES = 64 \* MiB/);
  assert.equal(recorded.heapCapBytes, 64 * MiB);
  for (const run of recorded.runs) {
    assert.equal(run.sha256, markerHash(run.bytes), "independently reconstruct marker + hole + marker hash");
    assert.equal(run.sha256, run.independentStreamSha256);
    nonnegative(run.allocatedBytes, "allocatedBytes");
    assert.ok(run.allocatedBytes > 0 && run.allocatedBytes < run.bytes / 64, "physically sparse");
    assert.equal(run.child.heapFlag, "--max-old-space-size=40");
    assert.equal(run.child.semiSpaceFlag, "--max-semi-space-size=8");
    for (const key of ["heapUsedPeak", "heapTotalPeak", "externalPeak", "arrayBuffersPeak", "rssPeak", "samples"]) {
      nonnegative(run.child[key], key);
      assert.ok(run.child[key] > 0);
    }
    assert.ok(run.child.samples >= run.bytes / MiB, "every chunk sampled");
    assert.ok(run.child.heapUsedPeak <= bounds.childHeapUsedMax);
    assert.ok(run.child.externalPeak <= bounds.childExternalMax);
    assert.ok(run.child.heapUsedPeak <= run.child.heapTotalPeak);
    assert.ok(run.child.heapTotalPeak <= recorded.heapCapBytes);
    assert.ok(run.child.arrayBuffersPeak <= run.child.externalPeak);
    for (const value of Object.values(run.parent)) nonnegative(value, "parent RSS");
    assert.equal(run.parent.rssGrowth, run.parent.rssPeak - run.parent.rssStart);
    assert.ok(run.parent.rssGrowth <= bounds.parentRssGrowthMax);
  }
  for (const [metric, bound] of [["heapUsedPeak", bounds.childHeapUsedGrowthMax], ["externalPeak", bounds.childExternalGrowthMax]]) {
    const peaks = recorded.runs.map(r => r.child[metric]);
    assert.ok(Math.max(...peaks) - Math.min(...peaks) <= bound, `${metric}: max minus min across ALL sizes`);
  }
  assert.deepEqual(recorded.mutations.map(m => m.mutation).sort(), ["overwrite", "replacement", "truncation"]);
  for (const m of recorded.mutations) {
    assert.equal(m.outcome, "rejected");
    assert.equal(m.reasonCode, "intake/input-changed");
    assert.ok(m.mutatedAtBytesRead > 0 && m.mutatedAtBytesRead < m.bytes, "mutated mid-read");
  }
  const progress = recorded.progress;
  assert.equal(progress.bytesTotal, GiB);
  assert.ok(progress.polls >= progress.distinctBytesDone.length);
  assert.ok(progress.distinctBytesDone.some(n => n > 0 && n < GiB));
  for (let i = 0; i < progress.distinctBytesDone.length; i++) {
    const n = progress.distinctBytesDone[i];
    nonnegative(n, "bytesDone");
    assert.ok(n <= GiB);
    if (i) assert.ok(n > progress.distinctBytesDone[i - 1], "monotonic status progress");
  }
});

test("evidence identifies exact test sources and discloses publication failures", t => {
  assert.deepEqual(Object.keys(recorded.testSourceSha256).sort(), ["test/intake-sparse.test.mjs", "test/support/intake-sparse.mjs"]);
  for (const [file, hash] of Object.entries(recorded.testSourceSha256)) {
    assert.equal(sha(readFileSync(path.join(ROOT, file))), hash, `${file}: measurement harness changed; rerun integration`);
  }
  assert.equal(recorded.base.commit, "86e7ba12c6bd4057a53b194c7a877e80388a013b");
  assert.equal(recorded.base.tree, "87f89ed261525a1aa09eb04481d973a49747c42a");
  assert.match(recorded.method.extrapolation, /^none/);
  assert.equal(recorded.publication.length, recorded.runs.length + recorded.mutations.length);
  const failed = recorded.publication.filter(r => r.status !== "succeeded");
  assert.equal(recorded.integration.publicationFailures, failed.length);
  assert.equal(recorded.integration.persistedDispositionVerified, failed.length === 0);
  for (const failure of failed) assert.equal(typeof failure.code, "string");
  assert.ok(recorded.limitations.length > 0);
  assert.equal(recorded.checks.integration.exitCode, 0);
  assert.equal(recorded.checks.integration.passed, 4);
  assert.equal(recorded.checks.integration.failed, 0);
  if (failed.length) {
    assert.ok(recorded.limitations.some(s => s.includes("publication.ts") && s.includes("denied")));
    t.diagnostic(`${failed.length} real service publication failures recorded; this check certifies streaming evidence only.`);
  }
});

test("sparse fixture and independent stream helper agree on an unaligned file", async () => {
  const scratch = path.join(ROOT, "test/scratch");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, "qa-sparse-"));
  try {
    const bytes = 4 * MiB + 123;
    const file = path.join(dir, "model.bin");
    const st = writeSparse(file, bytes);
    assert.equal(st.size, BigInt(bytes));
    assert.ok(st.blocks * 512n < st.size / 64n);
    assert.equal(await streamSha256(file), markerHash(bytes));
    assert.equal(expectedSparseSha256(bytes), markerHash(bytes));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
