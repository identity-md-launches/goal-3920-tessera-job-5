// Check for target "child": the real inspection child behind the process profile.
//
//   node --test qa/child.mjs        (from the repository root; Node built-ins only)
//
// The trunk carries no package.json, lockfile or dist/, so this check transpiles
// src/intake and src/verify with node:module's stripTypeScriptTypes into a
// throwaway overlay in the OS temp directory and removes it afterwards. Nothing
// is installed or fetched. It then
//   1. cross-checks the module and builtin allowlists against the sources,
//   2. drives the entry module itself over real files of every container kind,
//   3. on Node 24, the runtime the profile requires, runs the two focused suites
//      through real isolated children and accepts neither a failure nor a skip.
//      On an older Node it checks that the profile refuses to run instead.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRATCH = path.join(ROOT, "test", "scratch");
const NODE_24 = Number(process.versions.node.split(".")[0]) >= 24;
const SUITES = ["test/intake-child.test.mjs", "test/intake-process.test.mjs"];
const read = (name) => readFileSync(path.join(ROOT, name), "utf8");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

let base;
let entry;
let proc;
let limits;

before(async () => {
  // Keep the check self-contained on runners without an OS temp directory.
  // The target checkout is writable and the harness removes its scratch tree.
  mkdirSync(SCRATCH, { recursive: true });
  base = realpathSync(mkdtempSync(path.join(SCRATCH, "tessera-qa-child-")));
  const overlay = path.join(base, "overlay");
  for (const dir of ["intake", "verify"]) {
    mkdirSync(path.join(overlay, "dist", dir), { recursive: true });
    for (const name of readdirSync(path.join(ROOT, "src", dir)).filter((file) => file.endsWith(".ts"))) {
      const code = stripTypeScriptTypes(read(`src/${dir}/${name}`), { mode: "transform" });
      writeFileSync(path.join(overlay, "dist", dir, name.replace(/\.ts$/, ".js")), code);
    }
  }
  writeFileSync(path.join(overlay, "package.json"), '{"type":"module"}');
  mkdirSync(path.join(overlay, "test"));
  for (const suite of SUITES) writeFileSync(path.join(overlay, suite), read(suite));
  const load = (name) => import(pathToFileURL(path.join(overlay, "dist/intake", name)).href);
  entry = await load("child.js");
  proc = await load("process.js");
  limits = (await load("policy.js")).DEFAULT_INTAKE_LIMITS;
});
after(() => { if (base) rmSync(base, { recursive: true, force: true }); });

// ---- inert fixtures
const PICKLE = Buffer.from("\x80\x02cos\nsystem\nX\x06\0\0\0whoami\x85R.", "latin1");
const FILES = { "a.txt": Buffer.from("hello\n"), "sub/m.pkl": PICKLE, "sub/empty": Buffer.alloc(0) };
function tar(files) {
  const blocks = Object.entries(files).map(([name, body]) => {
    const h = Buffer.alloc(512);
    h.write(name, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124); h.write("00000000000\0", 136);
    h.fill(" ", 148, 156); h.write("0", 156); h.write("ustar\0" + "00", 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
    return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x800, 2); common.writeUInt16LE(0x21, 8); common.writeUInt32LE(crc32(body), 10);
    common.writeUInt32LE(body.length, 14); common.writeUInt32LE(body.length, 18); common.writeUInt16LE(Buffer.byteLength(name), 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, Buffer.from(name), body]);
    centrals.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\0", "latin1"), common, tail, Buffer.from(name)]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1"); end.writeUInt16LE(centrals.length, 8); end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function place(name, content) {
  const target = path.join(base, name);
  if (Buffer.isBuffer(content)) { writeFileSync(target, content); return { path: target, kind: "file" }; }
  mkdirSync(target);
  for (const [file, body] of Object.entries(content)) {
    mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    writeFileSync(path.join(target, file), body);
  }
  return { path: target, kind: "directory" };
}

/** Calls the entry as the bootstrap does. Fails if a second event is sent before the first was taken. */
async function drive(input) {
  const events = [];
  let busy = false;
  const outcome = await entry.runInspection({ input, limits, emit: async (event) => {
    assert.equal(busy, false, "events must be awaited one at a time");
    busy = true;
    await new Promise((resolve) => { setImmediate(resolve); });
    busy = false;
    events.push(event);
  } });
  assert.equal(busy, false);
  return { outcome, events };
}

test("the allowlists equal the import closure of the sources, and only the entry assembles the readers", () => {
  const modules = new Set();
  const builtins = new Set();
  const visit = (name) => {
    if (modules.has(name)) return;
    modules.add(name);
    const code = stripTypeScriptTypes(read(`src/${name.replace(/\.js$/, ".ts")}`), { mode: "transform" });
    assert.doesNotMatch(code, /\bimport\s*\(|\brequire\s*\(/, name);
    for (const [, from] of code.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)) {
      if (from.startsWith(".")) visit(path.posix.join(path.posix.dirname(name), from));
      else builtins.add(from);
    }
  };
  visit("intake/child.js");
  visit("intake/process-protocol.js");
  assert.equal(proc.INSPECTION_MODULES[0], "intake/child.js");
  assert.deepEqual([...modules].sort(), [...proc.INSPECTION_MODULES].sort());
  assert.deepEqual([...builtins].sort(), [...proc.INSPECTION_BUILTINS].sort());
  for (const name of ["net", "http", "https", "dns", "child_process", "worker_threads", "module", "vm", "os", "process"]) {
    assert.ok(!builtins.has(`node:${name}`), name);
  }
  // The parent side never loads what reads input.
  assert.doesNotMatch(read("src/intake/process.ts"), /from "\.\/(?:input|tar|zip|inspection|child)\.js"/);
});

test("the child gets one read grant and no way to widen it", () => {
  const args = proc.inspectionChildArguments("/data/package", 256n * 1024n * 1024n);
  assert.deepEqual(args.filter((arg) => arg.startsWith("--allow")), ["--allow-fs-read=/data/package"]);
  assert.ok(args.includes("--permission") && args.includes("--no-addons"));
});

test("directory, tar, gzip tar and ZIP go through the real readers and scanners to one outcome", async () => {
  const inputs = [place("dir", FILES), place("p.tar", tar(FILES)), place("p.tgz", gzipSync(tar(FILES))), place("p.zip", storedZip(FILES))];
  for (const input of inputs) {
    const { outcome, events } = await drive(input);
    assert.deepEqual(outcome, { outcome: "observed" }, input.path);
    assert.ok(events.every(({ type }) => type === "progress" || type === "file"), "the terminal event belongs to the bootstrap");
    const files = Object.fromEntries(events.filter(({ type }) => type === "file").map(({ file }) => [file.path, file]));
    assert.deepEqual(Object.keys(files).sort(), Object.keys(FILES).sort());
    for (const [name, body] of Object.entries(FILES)) assert.equal(files[name].sha256, sha256(body));
    assert.ok(files["sub/m.pkl"].findings.some(({ kind, detail }) => kind === "pickle-import" && detail.includes('"os"')));
  }
});

test("rejections return a reason and nothing else; a failed send is not hidden", async () => {
  const linked = place("linked", FILES);
  // A link that leaves the input, to a place this check made: no system path is named.
  symlinkSync("../dir", path.join(linked.path, "link"));
  assert.deepEqual((await drive(linked)).outcome, { outcome: "rejected", reason: "intake/link-rejected" });
  assert.deepEqual((await drive(place("up.tar", tar({ "../up": PICKLE })))).outcome, { outcome: "rejected", reason: "intake/path-traversal" });
  assert.deepEqual((await drive(place("nested", { "x.zip": storedZip(FILES) }))).outcome, { outcome: "rejected", reason: "inspection/unsupported-container" });
  const refusal = Object.assign(new Error("refused"), { code: "intake/result-too-large" });
  await assert.rejects(entry.runInspection({ input: { path: linked.path, kind: "directory" }, limits, emit: async () => { throw refusal; } }), refusal);
});

test("isolated children: the focused suites on Node 24, a refusal on anything older", { timeout: 600_000 }, async (t) => {
  if (!NODE_24) {
    const { result, files } = await proc.collectInspection(proc.createProcessIsolationRunner(), {
      input: place("old", FILES), policy: limits, budgets: proc.defaultInspectionBudgets(limits),
    });
    assert.deepEqual([result, files], [{ profile: "process", outcome: "refused", code: "runtime-unavailable" }, []]);
    t.diagnostic(`Node ${process.version}: isolated suites not run, they need Node 24`);
    return;
  }
  // The suites get a fresh environment that names only their temporary directory, inside this
  // check's own throwaway tree: nothing of the caller's environment is passed on or read.
  const temporary = path.join(base, "tmp");
  mkdirSync(temporary);
  const { status, stdout } = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...SUITES], {
    cwd: path.join(base, "overlay"), env: { TMPDIR: temporary }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  // Failure text names this check's own paths only by placeholder.
  const plain = (text) => text.replaceAll(base, "<base>").replaceAll(ROOT, "<root>");
  const failures = stdout.split("\n").filter((line) => /^\s*not ok/.test(line)).join("\n");
  if (status !== 0) {
    // Without a stack, the report carries no absolute path of the machine it ran on.
    const error = new assert.AssertionError({ message: plain(failures || stdout.slice(-2000)), actual: status, expected: 0, operator: "strictEqual" });
    error.stack = error.message;
    throw error;
  }
  const total = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(stdout)?.[1]);
  assert.deepEqual([total("fail"), total("skipped"), total("cancelled")], [0, 0, 0]);
  assert.ok(total("pass") >= 40);
  t.diagnostic(`Node ${process.version}: ${total("pass")} tests passed in isolated suites`);
});
