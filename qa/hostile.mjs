// Hostile intake qualification using Node builtins and the checkout's sources.
// Importing the focused suite runs its real directory/tar/zip readers and
// scanners through the in-memory TypeScript loader in test/support.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

await import("../test/intake-hostile.test.mjs");

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("intake readers reject before content execution or filesystem extraction", () => {
  const inspection = read("src/intake/inspection.ts");
  const inputs = read("src/intake/input.ts");
  const readers = ["src/intake/tar.ts", "src/intake/zip.ts"].map(read);
  assert.match(inspection, /createBoundedHash/);
  assert.match(inspection, /createPickleScanner/);
  assert.match(inputs, /O_RDONLY \| constants\.O_NOFOLLOW/);
  for (const source of [inspection, inputs, ...readers]) {
    assert.doesNotMatch(source, /child_process|node:child_process|\bexecFile\s*\(|\bspawn\s*\(/);
    assert.doesNotMatch(source, /\bunpickle\b|pickle\.loads|eval\s*\(/i);
  }
  assert.match(read("src/intake/pickle.ts"), /pickle-import/);
  assert.match(read("src/intake/pickle.ts"), /neither an unpickler/i);
});
