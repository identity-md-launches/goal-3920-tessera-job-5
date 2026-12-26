// Budget check for the intake process profile and its policy (Job 5, target "budgets").
//
// Builtins only, on the checkout alone: no build, no dependencies, no network,
// no child process, and nothing written to disk, so it needs no temporary
// directory. The real sources in src/intake are transpiled in memory with the Node
// builtin `module.stripTypeScriptTypes` and imported as data: modules. Expected values come from independent BigInt arithmetic written here,
// and the source text is cross-checked against the same constants.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { before, test } from "node:test";

const source = (name) => readFileSync(new URL(`../src/intake/${name}.ts`, import.meta.url), "utf8");
const urls = new Map();
/** The data: URL of one module, with its relative imports already replaced by theirs. Equal text is one module instance. */
function moduleUrl(name) {
  if (!urls.has(name)) {
    const code = stripTypeScriptTypes(source(name), { mode: "transform" })
      .replace(/(\bfrom\s*)"\.\/([a-z-]+)\.js"/g, (_, from, other) => `${from}${JSON.stringify(moduleUrl(other))}`);
    urls.set(name, `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  }
  return urls.get(name);
}

const KiB = 1024n;
const MiB = KiB * KiB;
const GiB = MiB * KiB;
const TiB = GiB * KiB;
const H36 = 36n * 60n * 60n * 1000n;
const H24 = 24n * 60n * 60n * 1000n;
const timerMax = 2n ** 31n - 1n;
// Independent of the sources: ceil(bytes / 50 000) + 300 000 ms, capped at 36 h.
const expectedWall = (bytes) => {
  const wall = 300_000n + (bytes + 49_999n) / 50_000n;
  return wall > H36 ? H36 : wall;
};

let policy;
let protocol;
let proc;
let limits;

before(async () => {
  policy = await import(moduleUrl("policy"));
  protocol = await import(moduleUrl("process-protocol"));
  proc = await import(moduleUrl("process"));
  limits = policy.DEFAULT_INTAKE_LIMITS;
});

const budgets = () => proc.defaultInspectionBudgets(limits);

test("defaults floor: 1 TiB per file and 4 TiB per package, with a 36-hour wall clock", () => {
  assert.equal(limits.maxFileBytes, TiB);
  assert.equal(limits.maxPackageBytes, 4n * TiB);
  assert.equal(BigInt(limits.time.maxMs), H36);
  assert.equal(BigInt(policy.MAX_WALL_CLOCK_MS), H36);
  assert.equal(BigInt(proc.PROCESS_HARD_CAPS.timeMs), H36);
});

test("per-file bound: 1 TiB accepted, 1 TiB + 1 refused as entry-too-large", () => {
  const ok = policy.createPackageAccounting(limits);
  ok.addEntry({ path: "weights.safetensors", declaredBytes: TiB });
  assert.equal(ok.totalDeclaredBytes, TiB);
  assert.throws(
    () => policy.createPackageAccounting(limits).addEntry({ path: "weights.safetensors", declaredBytes: TiB + 1n }),
    (error) => error instanceof policy.IntakeError && error.code === "intake/entry-too-large",
  );
});

test("per-package bound: 4 TiB accepted, one more byte refused as package-too-large", () => {
  const a = policy.createPackageAccounting(limits);
  for (let i = 0; i < 4; i++) a.addEntry({ path: `shard-${i}`, declaredBytes: TiB });
  assert.equal(a.totalDeclaredBytes, 4n * TiB);
  assert.throws(
    () => a.addEntry({ path: "extra", declaredBytes: 1n }),
    (error) => error instanceof policy.IntakeError && error.code === "intake/package-too-large",
  );
});

test("wall clock: policy matches the independent arithmetic at 1 TiB, 4 TiB and their neighbours", () => {
  for (const bytes of [TiB - 1n, TiB, TiB + 1n, 4n * TiB - 1n, 4n * TiB, 16n * TiB]) {
    assert.equal(BigInt(policy.evaluateTimeBudgetMs(limits.time, bytes)), expectedWall(bytes), `bytes ${bytes}`);
  }
  assert.equal(expectedWall(4n * TiB), 88_260_931n);
  assert.equal(policy.evaluateTimeBudgetMs(limits.time, 4n * TiB), 88_260_931);
  assert.ok(88_260_931n > H24 && 88_260_931n < H36, "over the old 24-hour cap, under the 36-hour cap");
  assert.ok(88_260_931n < timerMax);
});

test("launch plan: a 4 TiB package and an unknown total get 88 260 931 ms and 2 GiB of heap", () => {
  for (const known of [{ totalBytes: 4n * TiB }, {}]) {
    const plan = proc.planInspectionBudgets(limits, budgets(), known);
    assert.equal(BigInt(plan.wallMs), 88_260_931n);
    assert.equal(plan.plannedBytes, 4n * TiB);
    assert.equal(plan.heapBytes, 2n * GiB);
  }
});

test("launch plan: a compressed input is planned for its worst expansion, capped at 4 TiB", () => {
  const worst = proc.planInspectionBudgets(limits, budgets(), { totalBytes: GiB, encoding: "compressed" });
  assert.equal(worst.plannedBytes, 100n * GiB);
  assert.equal(BigInt(worst.wallMs), expectedWall(100n * GiB));
  const capped = proc.planInspectionBudgets(limits, budgets(), { totalBytes: TiB, encoding: "compressed" });
  assert.equal(capped.plannedBytes, 4n * TiB);
});

test("launch plan: caller caps only tighten, and the hard caps hold against a policy that asks for more", () => {
  const tight = proc.planInspectionBudgets(limits, { ...budgets(), timeMs: 1500, heapBytes: 128n * MiB }, { totalBytes: 4n * TiB });
  assert.equal(tight.wallMs, 1500);
  assert.equal(tight.heapBytes, 128n * MiB);
  const greedy = { ...limits, time: { baseMs: 1, bytesPerMs: 1n, maxMs: Number(timerMax) } };
  assert.equal(BigInt(proc.planInspectionBudgets(greedy, budgets(), { totalBytes: 16n * TiB }).wallMs), H36);
});

test("inactivity: its own rate, from proven bytes, under the caller's ceiling and the hard cap", () => {
  const step = 64n * MiB;
  for (const bytes of [0n, 1n, step, step + 1n, TiB - 1n, TiB, TiB + 1n, 4n * TiB]) {
    assert.equal(BigInt(proc.inspectionInactivityMs(limits, budgets(), bytes)), 60_000n + (bytes + step - 1n) / step, `bytes ${bytes}`);
  }
  assert.equal(proc.inspectionInactivityMs(limits, { ...budgets(), inactivityMs: 700 }, 4n * TiB), 700);
  const greedy = { ...limits, inactivity: { baseMs: 1, bytesPerMs: 1n, maxMs: Number(timerMax) } };
  assert.equal(proc.inspectionInactivityMs(greedy, { ...budgets(), inactivityMs: Number(timerMax) }, 4n * TiB), 3_600_000);
});

test("progress: four 1 TiB files read by two phases each prove 4 TiB, not 8, and one more byte is refused", () => {
  const sequence = new protocol.InspectionSequence(limits);
  const size = Number(TiB);
  const progress = (path, phase, declaredBytes = size) => ({ type: "progress", path, declaredBytes, bytesRead: declaredBytes, phase });
  let proven = 0n;
  for (const path of ["a", "b", "c", "d"]) {
    for (const event of [
      progress(path, "header-scan"), progress(path, "hashing"),
      { type: "file", file: { path, size, sha256: "0".repeat(64), findings: [], incomplete: false } },
    ]) {
      const { advanced, bytes } = sequence.accept(protocol.normalizeInspectionEvent(event, limits));
      assert.equal(advanced, true);
      proven += BigInt(bytes);
    }
  }
  assert.equal(proven, 4n * TiB);
  assert.throws(() => sequence.accept(progress("e", "hashing", 1)), protocol.InspectionProtocolError);
});

test("wire: every policy rejection code is a reject reason on the wire, once, and nothing else is a policy code", () => {
  assert.deepEqual(protocol.INSPECTION_REJECT_REASONS, policy.INTAKE_ERROR_CODES);
  assert.equal(new Set(policy.INTAKE_ERROR_CODES).size, policy.INTAKE_ERROR_CODES.length);
  for (const code of policy.INTAKE_ERROR_CODES) {
    assert.ok(protocol.isInspectionRejectReason(code), code);
    const frame = protocol.encodeInspectionFrame({ type: "end", outcome: "rejected", reason: code }, limits);
    assert.equal(protocol.parseInspectionFrame(frame.subarray(4), limits).reason, code);
  }
  assert.equal(protocol.isInspectionRejectReason("intake/not-a-code"), false);
  assert.equal(protocol.toInspectionRejectReason("inspection/short-read"), "intake/input-changed");
  assert.equal(protocol.toInspectionRejectReason("ERR_ACCESS_DENIED"), undefined);
});

test("cross-check against files: the 36-hour constant is the policy's and the process cap's, and no 24-hour cap remains", () => {
  const policySource = source("policy");
  const processSource = source("process");
  assert.match(policySource, /export const MAX_WALL_CLOCK_MS = 36 \* 60 \* 60 \* 1000;/);
  assert.match(policySource, /maxMs: MAX_WALL_CLOCK_MS\b/);
  assert.match(processSource, /timeMs: MAX_WALL_CLOCK_MS,/);
  assert.doesNotMatch(processSource, /timeMs: 24 \* 60 \* 60 \* 1000/);
});
