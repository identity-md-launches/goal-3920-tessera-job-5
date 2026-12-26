import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_INTAKE_LIMITS as defaults, IntakeError, assertValidLimits,
  createPackageAccounting, evaluateHeapBudgetBytes, evaluateTimeBudgetMs,
} from "../dist/intake/policy.js";
import { validateEntryPath } from "../dist/intake/paths.js";

const MiB = 1024n ** 2n;
const TiB = MiB ** 2n;
const timerMax = 2 ** 31 - 1;

function rejects(fn, code = "limit-invalid") {
  assert.throws(fn, error => {
    assert.ok(error instanceof IntakeError);
    assert.equal(error.code, `intake/${code}`);
    JSON.stringify(error.toInfo());
    return true;
  });
}

const limits = { ...defaults, maxFileBytes: 8n, maxPackageBytes: 12n, maxMetadataBytes: 5n };

test("actual bytes hit the package cap independently of understated declarations", () => {
  const a = createPackageAccounting(limits);
  a.addEntry({ path: "a", declaredBytes: 1n });
  a.addEntry({ path: "b", declaredBytes: 1n });
  a.addActualBytes(8n);
  a.addActualBytes(4n);
  rejects(() => a.addActualBytes(1n), "package-too-large");
  assert.equal(a.totalActualBytes, 12n);
  assert.equal(a.totalDeclaredBytes, 2n);
});

test("declared bytes hit the package cap before reading", () => {
  const a = createPackageAccounting(limits);
  a.addEntry({ path: "a", declaredBytes: 8n });
  a.addEntry({ path: "b", declaredBytes: 4n });
  rejects(() => a.addEntry({ path: "c", declaredBytes: 1n }), "package-too-large");
  assert.equal(a.totalDeclaredBytes, 12n);
  assert.equal(a.entryCount, 2);
  assert.equal(a.totalActualBytes, 0n);
});

test("metadata has its own inclusive cumulative cap", () => {
  const a = createPackageAccounting(limits);
  a.addMetadataBytes(2n);
  a.addMetadataBytes(3n);
  rejects(() => a.addMetadataBytes(1n), "metadata-too-large");
  assert.equal(a.totalMetadataBytes, 5n);
  assert.equal(a.totalActualBytes + a.totalDeclaredBytes, 0n);
});

test("declared expansion guard uses exact integer multiplication and a one-byte floor", () => {
  for (const declaredBytes of [0n, 3n]) {
    const a = createPackageAccounting({ ...limits, maxCompressionRatio: 3 });
    a.addEntry({ path: "a", declaredBytes });
    const allowed = declaredBytes === 0n ? 3n : 9n;
    a.addActualBytes(allowed);
    rejects(() => a.addActualBytes(1n), "compression-ratio");
    assert.equal(a.totalActualBytes, allowed);
  }
});

test("directory entries consume capacity independently of tiny files", () => {
  assert.equal(defaults.maxEntries, 10_000);
  assert.equal(defaults.maxSmallFiles, 5_000);
  const a = createPackageAccounting(defaults);
  for (let i = 0; i < 5000; i++) a.addEntry({ path: String(i), declaredBytes: 4096n });
  rejects(() => a.addEntry({ path: "extra", declaredBytes: 0n }), "too-many-small-files");
  a.addEntry({ path: "large", declaredBytes: 4097n });
  for (let i = 0; i < 4999; i++) a.addEntry({ path: "d" + i, declaredBytes: 0n, isDirectory: true });
  assert.equal(a.smallFileCount, 5000);
  assert.equal(a.entryCount, 10_000);
  rejects(() => a.addEntry({ path: "dir", declaredBytes: 0n, isDirectory: true }), "too-many-entries");
});

test("path ceiling counts UTF-8 bytes", () => {
  const path = "é".repeat(2048);
  validateEntryPath(defaults, path);
  rejects(() => validateEntryPath(defaults, path + "x"), "path-too-long");
});

test("malformed overrides fail with serializable policy errors", () => {
  for (const value of [null, undefined, [], {}, 1n]) rejects(() => assertValidLimits(value));
  for (const key of Object.keys(defaults)) {
    for (const value of [undefined, null, [], {}, "1", false]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: value }));
    }
  }
  for (const key of ["time", "inactivity", "heap"]) {
    for (const override of [{ baseMs: 1n }, { maxMs: 0 }, { bytesPerMs: 0n }, { bytesPerMs: 1 }]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: { ...defaults[key], ...override } }));
    }
  }
});

for (const [key, min, max] of [
  ["maxConcurrency", 1, 16], ["maxReadChunkBytes", 1, 16 * Number(MiB)],
  ["maxEntries", 1, 10_000], ["maxSmallFiles", 0, 10_000],
  ["maxPathBytes", 1, 4096], ["maxCompressionRatio", 1, Number.MAX_SAFE_INTEGER],
]) {
  test(`${key} override boundaries`, () => {
    for (const value of [min, max]) assertValidLimits({ ...defaults, [key]: value });
    for (const value of [min - 1, max + 1, 1.1, Infinity, NaN, 1n]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: value }));
    }
  });
}

test("wall clock covers both maxima at 50 MB/s plus startup, then saturates", () => {
  for (const size of [0n, 1n, 50_000n, 50_001n, TiB, 4n * TiB]) {
    const ms = evaluateTimeBudgetMs(defaults.time, size);
    assert.equal(ms, 300_000 + Math.ceil(Number(size) * 1000 / 50_000_000));
    assert.ok(ms < defaults.time.maxMs && ms <= timerMax);
  }
  assert.equal(evaluateTimeBudgetMs(defaults.time, 16n * TiB), 129_600_000);
});

test("idle scales independently and heap uses bytes even above timer range", () => {
  const idle = size => evaluateTimeBudgetMs(defaults.inactivity, size);
  const heap = size => evaluateHeapBudgetBytes(defaults.heap, size);
  assert.equal(idle(0n), 60_000);
  assert.equal(idle(64n * MiB + 1n), 60_002);
  assert.equal(idle(4n * TiB), 125_536);
  assert.equal(idle(1n << 80n), 900_000);
  assert.equal(heap(0n), 256n * MiB);
  assert.equal(heap(257n), 256n * MiB + 2n);
  assert.equal(heap(TiB), 2048n * MiB);
  assert.equal(heap(4n * TiB), heap(TiB));
  rejects(() => evaluateHeapBudgetBytes({ ...defaults.heap, maxMs: 0 }, TiB));
});

test("timer overrides must be usable as single Node delays", () => {
  for (const key of ["time", "inactivity"]) {
    const budget = { baseMs: 1, bytesPerMs: 1n, maxMs: timerMax };
    assertValidLimits({ ...defaults, [key]: budget });
    assert.equal(evaluateTimeBudgetMs(budget, 0n), 1);
    assert.equal(evaluateTimeBudgetMs(budget, TiB), timerMax);
    for (const override of [{ baseMs: 0 }, { maxMs: timerMax + 1 }, { baseMs: timerMax + 1 }]) {
      const bad = { ...budget, ...override };
      rejects(() => assertValidLimits({ ...defaults, [key]: bad }));
      rejects(() => evaluateTimeBudgetMs(bad, 0n));
    }
  }
});
