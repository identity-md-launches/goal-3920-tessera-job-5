// Check for target "scans": header/opcode scanners assembled behind inspectPackage.
//
//   node --test qa/scans.mjs        (from the repository root; Node built-ins only)
//
// The trunk carries sources and tests but no package.json, lockfile or dist/.
// This check therefore builds its own throwaway overlay in the OS temp
// directory: every src/**/*.ts it needs is turned into JavaScript with
// node:module's stripTypeScriptTypes (transform mode), laid out as dist/**
// next to copies of this target's four suites, and removed afterwards. An
// existing dist/ built by tsc is used instead when the running Node has no
// such built-in. Nothing is installed, fetched, executed from a fixture,
// unpickled or loaded as a model: fixtures are bytes made here.
//
// It then
//   1. cross-checks evidence against the files (imports, caps, versions),
//   2. exercises the assembly's invariants on real files read back from disk,
//   3. runs the four focused suites on the overlay and requires zero failures.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, cpSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCANNERS = ["inspection", "gguf", "safetensors", "pickle"];
const SUITES = SCANNERS.map((name) => `test/intake-${name}.test.mjs`);
const source = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

let overlay;
let mods;
let overlayKind;

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function buildOverlay() {
  overlay = mkdtempSync(path.join(tmpdir(), "tessera-scans-"));
  writeFileSync(path.join(overlay, "package.json"), JSON.stringify({ type: "module", private: true }));
  const dist = path.join(overlay, "dist");
  if (typeof nodeModule.stripTypeScriptTypes === "function") {
    overlayKind = "stripTypeScriptTypes";
    for (const dir of ["src/intake", "src/verify"]) {
      for (const file of walk(path.join(ROOT, dir))) {
        const rel = path.relative(path.join(ROOT, "src"), file).replace(/\.ts$/, ".js");
        let js;
        try {
          js = nodeModule.stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "transform" });
        } catch (error) {
          // Only a file this check imports can fail it; that import then names the file.
          js = `throw new Error(${JSON.stringify(`cannot transform ${rel}: ${String(error?.message ?? error).slice(0, 200)}`)});\n`;
        }
        mkdirSync(path.dirname(path.join(dist, rel)), { recursive: true });
        writeFileSync(path.join(dist, rel), js);
      }
    }
  } else if (existsSync(path.join(ROOT, "dist", "intake", "inspection.js"))) {
    overlayKind = "existing dist/";
    cpSync(path.join(ROOT, "dist"), dist, { recursive: true });
  } else {
    throw new Error(`Node ${process.version} has no node:module stripTypeScriptTypes and there is no dist/: use Node >= 22.13 or build first`);
  }
  mkdirSync(path.join(overlay, "test"));
  for (const suite of SUITES) writeFileSync(path.join(overlay, suite), source(suite));
}

const load = (rel) => import(pathToFileURL(path.join(overlay, "dist", rel)).href);

before(async () => {
  const warn = process.emitWarning;
  process.emitWarning = (message, ...rest) => (String(message).includes("stripTypeScriptTypes") ? undefined : warn.call(process, message, ...rest));
  try { buildOverlay(); } finally { process.emitWarning = warn; }
  mods = {
    inspection: await load("intake/inspection.js"),
    policy: await load("intake/policy.js"),
    paths: await load("intake/paths.js"),
    pickle: await load("intake/pickle.js"),
    safetensors: await load("intake/safetensors.js"),
    gguf: await load("intake/gguf.js"),
    sha256: await load("verify/sha256.js"),
  };
});
after(() => { if (overlay) rmSync(overlay, { recursive: true, force: true }); });

// ---- byte fixtures ------------------------------------------------------------------------------
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const gstr = (v) => Buffer.concat([u64(Buffer.byteLength(v)), Buffer.from(v)]);
function safetensorsBytes(payload) {
  const header = Buffer.from(JSON.stringify({
    __metadata__: { format: "pt" },
    w: { dtype: "U8", shape: [payload - 4], data_offsets: [4, payload] },
    b: { dtype: "F32", shape: [1], data_offsets: [0, 4] },
  }));
  return Buffer.concat([u64(header.length), header, Buffer.alloc(payload, 3)]);
}
function ggufBytes() {
  const header = Buffer.concat([
    Buffer.from("GGUF"), u32(3), u64(1), u64(1), gstr("general.alignment"), u32(4), u32(32),
    gstr("weight"), u32(1), u64(64), u32(0), u64(0),
  ]);
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), Buffer.alloc(256, 9)]);
}
// protocol 2 pickle whose unpickling would call os.system: inert bytes, only ever opcode-scanned.
const EVIL = Buffer.concat([Buffer.from([0x80, 2]), Buffer.from("cos\nsystem\nq\0X\x06\0\0\0whoamiq\x01\x85q\x02Rq\x03.", "latin1")]);
const manyImports = (n) => Buffer.concat([
  Buffer.from([0x80, 2]), ...Array.from({ length: n }, (_, i) => Buffer.from(`cpkg_${i}.mod\nattr_${"y".repeat(64)}_${i}\n0`, "latin1")), Buffer.from("N."),
]);

/** One package of real files on disk, each member streamed from its file exactly once. */
function diskPackage(files, chunkBytes) {
  const { validateEntryPath } = mods.paths;
  const limits = mods.policy.DEFAULT_INTAKE_LIMITS;
  const dir = mkdtempSync(path.join(overlay, "pkg-"));
  const opened = new Map();
  const members = files.map(([name, bytes]) => {
    const full = path.join(dir, name);
    writeFileSync(full, bytes);
    return {
      path: validateEntryPath(limits, name), kind: "file", declaredBytes: BigInt(statSync(full).size),
      openStream() {
        opened.set(name, (opened.get(name) ?? 0) + 1);
        const stream = createReadStream(full, { highWaterMark: chunkBytes });
        return { chunks: () => stream, cancel: async () => { stream.destroy(); } };
      },
    };
  });
  let released = false;
  const deps = {
    ...mods.inspection.SCANNER_FACTORIES,
    withInput: async (_path, _limits, use) => { try { return await use({ kind: "directory", root: { directoryPath: dir } }); } finally { released = true; } },
    readDirectory: () => (async function* () { yield* members; })(),
    readTar: () => { throw new Error("unused"); },
    readZip: () => { throw new Error("unused"); },
  };
  return { dir, deps, opened, limits, get released() { return released; } };
}
async function inspect(pkg, request = {}) {
  const events = [];
  await mods.inspection.inspectPackage(pkg.deps, { inputPath: pkg.dir, limits: pkg.limits, ...request }, (event) => { events.push(event); });
  return events;
}
const filesOf = (events) => events.filter((event) => event.type === "file").map((event) => event.file);
const fileSha = (full) => createHash("sha256").update(readFileSync(full)).digest("hex");

describe("evidence cross-checked against the files", () => {
  test("scanner sources import no execution, process, network or filesystem module", () => {
    const allowed = new Set([
      "node:util", "node:util/types", "./policy.js", "./ports.js", "./paths.js", "../verify/sha256.js",
      "./gguf.js", "./pickle.js", "./safetensors.js",
    ]);
    for (const name of SCANNERS) {
      const text = source(`src/intake/${name}.ts`);
      const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gms)].map((m) => m[1]);
      assert.ok(specifiers.length > 0, name);
      for (const specifier of specifiers) assert.ok(allowed.has(specifier), `${name}.ts imports ${specifier}`);
      assert.ok(!/\bimport\s*\(/.test(text), `${name}.ts has a dynamic import`);
      assert.ok(!/\brequire\s*\(/.test(text), `${name}.ts uses require`);
      assert.ok(!/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/.test(text), `${name}.ts evaluates code`);
      assert.ok(!/child_process|worker_threads|node:vm|node:fs|node:net|node:http|process\.binding|WebAssembly/.test(text), `${name}.ts reaches outside`);
    }
  });

  test("safetensors property cap equals the policy's maxEntries ceiling, and its tests say 10,000", () => {
    const cap = Number(/const MAX_PROPERTIES = ([\d_]+);/.exec(source("src/intake/safetensors.ts"))[1].replaceAll("_", ""));
    const ceiling = Number(/const MAX_ENTRIES = ([\d_]+);/.exec(source("src/intake/policy.ts"))[1].replaceAll("_", ""));
    assert.equal(cap, 10_000);
    assert.equal(cap, ceiling);
    assert.equal(mods.policy.DEFAULT_INTAKE_LIMITS.maxEntries, ceiling);
    const tests = source("test/intake-safetensors.test.mjs");
    assert.ok(!/65[_,]?53[56]/.test(tests.replace(/repeat\(65_53[45]\)/g, "")), "a stale 65,536-property expectation remains");
    assert.match(tests, /length: 10_000 \}/);
    assert.match(tests, /length: 9_999 \}/);
  });

  test("declared lengths are checked before the header buffer is allocated", () => {
    const text = source("src/intake/safetensors.ts");
    const check = text.indexOf("checkHeaderBytes(policy, headerBytes)");
    const bounds = text.indexOf("headerBytes > declaredBytes - 8n");
    const alloc = text.indexOf("new Uint8Array(Number(headerBytes))");
    assert.ok(check > 0 && bounds > check && alloc > bounds, "cap, then member bounds, then allocation");
    assert.equal(text.split("new Uint8Array(").length - 1, 2, "prefix and header are the only buffers");
    const gguf = source("src/intake/gguf.ts");
    assert.match(gguf, /maxParsedHeaderBytes - this\.#consumed/);
    assert.match(gguf, /MAX_TENSOR_ENTRIES\) throw/);
  });

  test("versions and factories exported by the build match the sources", () => {
    const { INSPECTION_SCANNER_VERSION, SCANNER_FACTORIES, DEFAULT_INSPECTION_OUTPUT_LIMITS, INSPECTION_FINDING_KINDS } = mods.inspection;
    for (const [name, constant] of [["pickle", "PICKLE_SCANNER_VERSION"], ["safetensors", "SAFETENSORS_SCANNER_VERSION"], ["gguf", "GGUF_SCANNER_VERSION"]]) {
      const declared = new RegExp(`export const ${constant} = "([^"]+)"`).exec(source(`src/intake/${name}.ts`))[1];
      assert.equal(mods[name][constant], declared);
      assert.ok(INSPECTION_SCANNER_VERSION.split(";").includes(declared), `${declared} in ${INSPECTION_SCANNER_VERSION}`);
    }
    assert.equal(SCANNER_FACTORIES.createPickleScanner, mods.pickle.createPickleScanner);
    assert.equal(SCANNER_FACTORIES.createGgufScanner, mods.gguf.createGgufScanner);
    assert.equal(SCANNER_FACTORIES.createSafetensorsScanner, mods.safetensors.createSafetensorsScanner);
    assert.equal(DEFAULT_INSPECTION_OUTPUT_LIMITS.maxFileEventBytes, 48 * 1024);
    assert.ok(mods.pickle.PICKLE_SCANNER_BOUNDS.maxFindingBytes < DEFAULT_INSPECTION_OUTPUT_LIMITS.maxFileEventBytes);
    assert.ok(mods.pickle.PICKLE_SCANNER_BOUNDS.maxFindings < DEFAULT_INSPECTION_OUTPUT_LIMITS.maxFindingsPerFile);
    assert.equal(INSPECTION_FINDING_KINDS.omitted, "inspection-findings-omitted");
  });
});

describe("assembly invariants on files read back from disk", () => {
  const fixtures = () => [
    ["model.safetensors", safetensorsBytes(70_000)],
    ["model.gguf", ggufBytes()],
    ["evil.pkl", EVIL],
    ["disguised.txt", EVIL],
    ["imports.pkl", manyImports(4000)],
    ["notes.md", Buffer.from("plain text, hashed only\n")],
    ["empty.dat", Buffer.alloc(0)],
  ];

  test("for every chunk size: one open per file, sha256 equals the file's, events fit 48 KiB, same findings", async () => {
    let reference;
    for (const chunkBytes of [1, 7, 4096, 65_536, 1 << 20]) {
      const pkg = diskPackage(fixtures(), chunkBytes);
      const events = await inspect(pkg);
      assert.deepEqual(events.at(-1), { type: "end", outcome: "observed" });
      assert.equal(events.filter((event) => event.type === "end").length, 1);
      assert.equal(pkg.released, true);
      const files = filesOf(events);
      assert.equal(files.length, 7);
      for (const file of files) {
        const full = path.join(pkg.dir, file.path);
        assert.equal(pkg.opened.get(file.path), 1, `${file.path} opened once`);
        assert.equal(file.size, statSync(full).size);
        assert.equal(file.sha256, fileSha(full), `${file.path} at chunk ${chunkBytes}`);
        // Job 1's bounded digest over the same file agrees.
        const bounded = mods.sha256.createBoundedHash(file.size);
        bounded.update(readFileSync(full));
        assert.equal(bounded.finish(), file.sha256);
        assert.ok(Buffer.byteLength(JSON.stringify({ type: "file", file })) <= 48 * 1024, file.path);
        assert.ok(!/\b(safe|clean|benign|trusted|verified|harmless)\b/i.test(JSON.stringify(file.findings)), "no safety claim");
      }
      reference ??= files;
      assert.deepEqual(files, reference, `chunk ${chunkBytes}`);
    }
    const by = Object.fromEntries(reference.map((file) => [file.path, file]));
    assert.match(by["model.safetensors"].findings.at(-1).detail, /^format=safetensors headerBytes=\d+ tensors=2$/);
    assert.match(by["model.gguf"].findings.at(-1).detail, /^format=gguf headerBytes=\d+ tensors=1$/);
    for (const name of ["evil.pkl", "disguised.txt"]) {
      const imports = by[name].findings.filter((f) => f.kind === "pickle-import").map((f) => JSON.parse(f.detail));
      assert.deepEqual(imports, [{ opcode: "GLOBAL", module: "os", name: "system" }], name);
      assert.equal(by[name].incomplete, true);
      assert.ok(!JSON.stringify(by[name]).includes("whoami"));
    }
    const many = by["imports.pkl"];
    assert.equal(many.incomplete, true);
    assert.ok(many.findings.some((f) => f.kind === "pickle-incomplete") && many.findings.some((f) => f.kind === "pickle-opcodes"));
    assert.ok(many.findings.filter((f) => f.kind === "pickle-import").length < 4000);
    assert.deepEqual([by["notes.md"].findings, by["notes.md"].incomplete, by["empty.dat"].findings], [[], false, []]);
  });

  test("tightening the event keeps the incomplete summary and counts what was left out", async () => {
    const full = filesOf(await inspect(diskPackage([["imports.pkl", manyImports(4000)]], 8192)))[0];
    assert.ok(Buffer.byteLength(JSON.stringify(full)) > 8192, "the fixture needs more than the tightened events allow");
    for (const maxFileEventBytes of [8192, 4096, 1024, 640]) {
      const pkg = diskPackage([["imports.pkl", manyImports(4000)]], 8192);
      const file = filesOf(await inspect(pkg, { output: { maxFileEventBytes } }))[0];
      assert.ok(Buffer.byteLength(JSON.stringify(file)) <= maxFileEventBytes);
      assert.equal(file.sha256, fileSha(path.join(pkg.dir, "imports.pkl")));
      assert.equal(file.incomplete, true);
      assert.ok(file.findings.some((f) => f.kind === "pickle-incomplete"), String(maxFileEventBytes));
      const note = file.findings.at(-1);
      assert.equal(note.kind, "inspection-findings-omitted");
      const [, omitted, , reported] = /^omitted=(\d+) shortened=(\d+) reported=(\d+);/.exec(note.detail).map(Number);
      assert.equal(reported, file.findings.length - 1);
      assert.equal(omitted + reported, full.findings.length);
    }
  });

  test("hostile declarations and renamed files reject the package with a fixed code and no file event", async () => {
    const oversized = Buffer.concat([u64(mods.policy.DEFAULT_INTAKE_LIMITS.maxParsedHeaderBytes + 1n), Buffer.from("{}")]);
    const lyingGguf = ggufBytes(); lyingGguf.writeBigUInt64LE(1n << 60n, 8);
    const grown = safetensorsBytes(64);
    for (const [name, bytes, reason] of [
      ["w.safetensors", oversized, "intake/header-too-large"],
      ["w.safetensors", Buffer.concat([u64(1n << 63n), Buffer.from("{}")]), "intake/header-too-large"],
      ["w.safetensors", Buffer.concat([u64(500), Buffer.from("{}")]), "inspection/scanner-failed"],
      ["w.safetensors", grown.subarray(0, grown.length - 1), "inspection/scanner-failed"],
      ["w.gguf", lyingGguf, "intake/header-too-large"],
      ["evil.safetensors", EVIL, "intake/header-too-large"],
      ["evil.gguf", EVIL, "intake/header-too-large"],
      ["nested.zip", Buffer.from("PK\u0003\u0004"), "inspection/unsupported-container"],
    ]) {
      const pkg = diskPackage([["ok.md", Buffer.from("x")], [name, bytes]], 4096);
      const events = await inspect(pkg);
      assert.deepEqual(events.at(-1), { type: "end", outcome: "rejected", reason }, name);
      assert.deepEqual(filesOf(events).map((file) => file.path), ["ok.md"]);
      assert.equal(pkg.released, true);
    }
    // a file that is longer or shorter on disk than declared is rejected, whatever scanner reads it
    for (const delta of [1n, -1n]) {
      const pkg = diskPackage([["evil.pkl", EVIL]], 5);
      const members = [];
      for await (const member of pkg.deps.readDirectory()) members.push({ ...member, declaredBytes: member.declaredBytes + delta });
      pkg.deps.readDirectory = () => (async function* () { yield* members; })();
      const events = await inspect(pkg);
      assert.equal(events.at(-1).reason, delta > 0n ? "inspection/short-read" : "inspection/overlong-read");
      assert.equal(filesOf(events).length, 0);
    }
  });
});

describe("focused suites on the overlay", () => {
  test("inspection, gguf, safetensors and pickle suites pass with zero failures", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...SUITES], {
      cwd: overlay, env, encoding: "utf8", timeout: 20 * 60 * 1000, maxBuffer: 256 * 1024 * 1024,
    });
    const out = `${run.stdout ?? ""}`;
    const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(out)?.[1] ?? NaN);
    const failures = out.split("\n").filter((line) => /^\s*not ok /.test(line)).slice(0, 20).join("\n");
    assert.equal(run.error, undefined, String(run.error));
    assert.equal(run.status, 0, `suites exited ${run.status} (${overlayKind})\n${failures}\n${String(run.stderr).slice(-2000)}`);
    assert.equal(count("fail"), 0, failures);
    assert.equal(count("cancelled"), 0);
    assert.ok(count("pass") >= 260, `only ${count("pass")} tests passed`);
    assert.equal(count("pass"), count("tests") - count("skipped") - count("todo"));
  });
});
