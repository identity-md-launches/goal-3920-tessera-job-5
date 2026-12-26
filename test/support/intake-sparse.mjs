// Test-only support for test/intake-sparse.test.mjs (Job 5, target "sparse").
//
// Node built-ins only. It transpiles src/ with node:module's
// stripTypeScriptTypes into a throwaway overlay under test/scratch, so the
// real service, session, identity gate, intake-state backend, process runner
// and inspection child run exactly as written. Five modules are replaced:
//
//   persistence/jcs.js, persistence/operations.js  absent from this trunk
//                                                   (Job 1-3 base modules);
//                                                   small faithful stand-ins
//   intake/projection.js, intake/publication.js,   record what the service
//   intake/release.js                              would publish; streaming
//                                                   does not depend on them
//
// and the child entry intake/child.js is the real entry with one test-only
// wrapper: it samples process.memoryUsage() inside the child on a short timer
// and on every event, and reports the peaks as one extra "probe" finding on
// each file event. That finding is the only channel out of the locked-down
// child, and it never exists outside this overlay.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createReadStream } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const KiB = 1024;
export const MiB = 1024 * KiB;
export const GiB = 1024 * MiB;
export const MARKER = Buffer.from("TESSERA-SPARSE-1");
export const PROBE_KIND = "qa-sparse-memory";

const STUBS = {
  "persistence/jcs.js": `import { createHash } from "node:crypto";
export function canonicalize(value) {
  if (typeof value === "bigint") return JSON.stringify(value.toString(10));
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  return "{" + Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}
export const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");
export const canonicalDigest = (value) => sha256Hex(canonicalize(value));
`,
  "persistence/operations.js": `export const verifyOperationReceipt = async (_reader, entry) => entry.receipt;
export const applyIntakeCreate = async () => { throw new Error("not used by the sparse suite"); };
`,
  "intake/projection.js": `export function projectIntake(input) {
  (globalThis.__sparse ??= { projections: [] }).projections.push(input);
  return { publicRecords: [{ recordType: "intake-disposition", intakeId: "sparse-" + input.operationRef }], sealed: [], overflow: false };
}
`,
  "intake/publication.js": `export function createIntakePublication() {
  return { async publish(_actor, _capability, request) {
    return { status: "succeeded", operationRef: request.operationRef, replayed: false,
      receipt: { operationRef: request.operationRef, committedAt: "2026-04-01T00:00:00.000Z", revisions: [] } };
  } };
}
`,
  "intake/release.js": `export function createIntakeRelease() {
  return { async release() { return { status: "invalid-request", operationRef: null, error: { code: "invalid-request", message: "unused" } }; } };
}
`,
};

/** The instrumented entry: the real child.ts, with its export renamed and wrapped. */
function instrumentedChild(source) {
  const real = source.replace(/export const runInspection(\s*:\s*InspectionEntry)?\s*=/, "const realRunInspection$1 =");
  if (real === source) throw new Error("child.ts no longer exports runInspection as expected");
  return `${real}
// ---- test-only instrumentation (qa/sparse) ----
export const runInspection = async (args) => {
  const peak = { heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0, rss: 0, samples: 0 };
  const sample = () => {
    const m = process.memoryUsage();
    peak.samples++;
    for (const key of ["heapUsed", "heapTotal", "external", "arrayBuffers", "rss"]) if (m[key] > peak[key]) peak[key] = m[key];
  };
  sample();
  const timer = setInterval(sample, 5);
  try {
    return await realRunInspection({ ...args, emit: async (event) => {
      sample();
      if (event.type === "file") {
        const detail = JSON.stringify(peak);
        event = { ...event, file: { ...event.file, findings: [...event.file.findings, { kind: ${JSON.stringify(PROBE_KIND)}, detail }] } };
      }
      return args.emit(event);
    } });
  } finally { clearInterval(timer); }
};
`;
}

/** Writes the overlay and returns its directory and a module loader. Remove it with `rmSync(base, { recursive, force })`. */
export function buildOverlay() {
  const scratch = path.join(ROOT, "test", "scratch");
  mkdirSync(scratch, { recursive: true });
  const base = realpathSync(mkdtempSync(path.join(scratch, "tessera-sparse-")));
  const dist = path.join(base, "dist");
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, "src", dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!entry.name.endsWith(".ts")) continue;
      const out = path.join(dist, rel.replace(/\.ts$/, ".js"));
      mkdirSync(path.dirname(out), { recursive: true });
      const text = readFileSync(path.join(ROOT, "src", rel), "utf8");
      writeFileSync(out, rel === "intake/child.ts"
        ? stripTypeScriptTypes(instrumentedChild(text), { mode: "transform" })
        : stripTypeScriptTypes(text, { mode: "transform" }));
    }
  };
  walk("");
  for (const [rel, code] of Object.entries(STUBS)) {
    mkdirSync(path.dirname(path.join(dist, rel)), { recursive: true });
    writeFileSync(path.join(dist, rel), code);
  }
  writeFileSync(path.join(base, "package.json"), '{"type":"module"}');
  const load = (rel) => import(pathToFileURL(path.join(dist, rel)).href);
  return { base, dist, load };
}

/** A sparse file: `size` bytes, MARKER at both ends, a hole in between. Nothing in the hole is ever written. */
export function writeSparse(file, size) {
  const fd = openSync(file, "w");
  try {
    writeSync(fd, MARKER, 0, MARKER.length, 0);
    writeSync(fd, MARKER, 0, MARKER.length, size - MARKER.length);
  } finally { closeSync(fd); }
  return statSync(file, { bigint: true });
}

/** SHA-256 of the sparse content computed without touching the file: marker, zeros, marker. */
export function expectedSparseSha256(size) {
  const hash = createHash("sha256").update(MARKER);
  const zeros = Buffer.alloc(4 * MiB);
  let left = size - 2 * MARKER.length;
  while (left > 0) { const n = Math.min(left, zeros.length); hash.update(n === zeros.length ? zeros : zeros.subarray(0, n)); left -= n; }
  return hash.update(MARKER).digest("hex");
}

/** An independent streaming SHA-256 over the file itself (fs read stream, 4 MiB chunks). */
export async function streamSha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * MiB })) hash.update(chunk);
  return hash.digest("hex");
}

/** A minimal store: the real intake-state backend over an in-memory snapshot plus an operation map. */
export function createStore(state) {
  let current = state.emptyMemoryIntakeState();
  let operations = new Map();
  const readerOf = (ops) => state.bindIntakeState(
    { operation: async (ref) => ops.get(ref) ?? null },
    state.memoryIntakeBackend(() => current),
  );
  async function transact(fn) {
    let staged = null, stagedOps = null, open = true;
    const read = () => { if (!open) throw new Error("ended"); return staged ?? current; };
    const write = () => { if (!open) throw new Error("ended"); return staged ??= state.copyMemoryIntakeState(current); };
    const tx = state.bindIntakeState({
      operation: async (ref) => (stagedOps ?? operations).get(ref) ?? null,
      recordOperation(ref, entry) { stagedOps ??= new Map(operations); stagedOps.set(ref, entry); },
    }, state.memoryIntakeBackend(read, write));
    try {
      const value = await fn(tx);
      await state.intakeCallsSettled(tx);
      if (staged !== null) current = staged;
      if (stagedOps !== null) operations = stagedOps;
      return value;
    } finally { open = false; }
  }
  return { transact, read: async (fn) => fn(readerOf(operations)) };
}

/** Parses the probe finding of a file, if any. */
export function probeOf(file) {
  const found = file.findings.find((f) => f.kind === PROBE_KIND);
  return found ? JSON.parse(found.detail) : null;
}

export function removeTree(dir) { rmSync(dir, { recursive: true, force: true }); }
