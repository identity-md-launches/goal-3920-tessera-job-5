import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const guide = read("docs/intake.md");
const source = stripTypeScriptTypes(read("src/intake/policy.ts"), { mode: "transform" });
const policy = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const limits = policy.DEFAULT_INTAKE_LIMITS;
const rows = guide.split("\n").filter(line => line.startsWith("| "))
  .map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
function row(name) {
  const matches = rows.filter(cells => cells[0] === String(name));
  assert.equal(matches.length, 1, String(name));
  return matches[0].slice(1);
}

test("every documented scalar default and policy ceiling agrees with the validator", () => {
  for (const [key, value] of Object.entries(limits)) {
    if (typeof value === "object") continue;
    const [initial, ceiling, unit] = row(key);
    assert.equal(initial, String(value), key);
    assert.equal(unit.includes("bigint"), typeof value === "bigint", key);
    const big = typeof value === "bigint";
    const max = big ? BigInt(ceiling) : ceiling === "S" ? Number.MAX_SAFE_INTEGER : Number(ceiling);
    const validate = n => policy.assertValidLimits({
      ...limits, ...(key === "maxFileBytes" ? { maxPackageBytes: max } : {}), [key]: n,
    });
    validate(max);
    assert.throws(() => validate(max + (big ? 1n : 1)), { code: "intake/limit-invalid" });
    if (key === "maxSmallFiles") validate(0);
    else assert.throws(() => validate(big ? 0n : 0), { code: "intake/limit-invalid" });
  }
});

test("budget table covers all scaled defaults and both TiB examples", () => {
  for (const [key, value] of Object.entries(limits)) {
    if (typeof value !== "object") continue;
    assert.deepEqual(row(key).slice(0, 3),
      [value.baseMs, value.bytesPerMs, value.maxMs].map(String));
  }
  for (const bytes of [1n << 40n, 4n << 40n]) {
    const { time, inactivity, heap } = limits;
    const raw = BigInt(heap.baseMs) + (bytes + heap.bytesPerMs - 1n) / heap.bytesPerMs;
    assert.deepEqual(row(bytes), [
      policy.evaluateTimeBudgetMs(time, bytes),
      policy.evaluateTimeBudgetMs(inactivity, bytes),
      raw, policy.evaluateHeapBudgetBytes(heap, bytes),
    ].map(String));
  }
});

test("four default shards fit exactly and the next byte fails", () => {
  const account = policy.createPackageAccounting(limits);
  const shard = 1n << 40n;
  const add = declaredBytes => account.addEntry({ path: String(account.entryCount), declaredBytes });
  assert.throws(() => add(shard + 1n), { code: "intake/entry-too-large" });
  for (let i = 0; i < 4; i++) {
    add(shard);
    account.addActualBytes(shard);
  }
  assert.equal(account.totalActualBytes, 4n << 40n);
  assert.throws(() => add(1n), { code: "intake/package-too-large" });
  assert.throws(() => account.addActualBytes(1n), { code: "intake/package-too-large" });
});
