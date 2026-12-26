// Child-side inspection loop (Job 5): generated streams, no real I/O.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { DEFAULT_INTAKE_LIMITS } from "../dist/intake/policy.js";
import { PathRegistry, validateEntryPath } from "../dist/intake/paths.js";
import { classifyFile, inspectPackage } from "../dist/intake/inspection.js";

const L = DEFAULT_INTAKE_LIMITS;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const vp = (raw, limits = L) => validateEntryPath(limits, raw);

function stream(bytes, splits, hooks = {}) {
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    chunks() {
      return (async function* () {
        let at = 0;
        for (const n of splits ?? [bytes.length]) {
          if (n === 0) continue;
          hooks.before?.(at);
          yield bytes.subarray(at, at + n);
          at += n;
        }
        if (!splits && bytes.length === 0) return;
      })();
    },
    async cancel() { cancelled = true; },
  };
}
function file(raw, bytes, { splits, declared, streamObj } = {}) {
  const s = streamObj ?? stream(bytes, splits);
  return { path: vp(raw), kind: "file", declaredBytes: BigInt(declared ?? bytes.length), openStream: () => s, s };
}
const dir = (raw) => ({ path: vp(raw), kind: "directory", declaredBytes: 0n });

function scannerFactory(log, result = {}) {
  return (kind) => () => ({
    pushed: 0,
    push(c) { log.push([kind, c.byteLength]); },
    finish() {
      if (kind === "pickle") return { opcodeCount: 3, scannedBytes: 9n, truncated: false, findings: [{ kind: "pickle-import", detail: "os.system" }], ...result };
      return { format: kind, headerBytes: 2n, entries: [{ name: "x" }], findings: [], ...result };
    },
  });
}
function deps(members, over = {}) {
  const log = [];
  const mk = scannerFactory(log);
  return {
    log,
    withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { deps.cleaned = true; } },
    readDirectory: () => (async function* () { for (const m of members) yield m; })(),
    readTar: () => { throw new Error("no"); },
    readZip: () => { throw new Error("no"); },
    createSafetensorsScanner: mk("safetensors"),
    createGgufScanner: mk("gguf"),
    createPickleScanner: mk("pickle"),
    ...over,
  };
}
async function run(d, req = {}, sink) {
  const events = [];
  await inspectPackage(d, { inputPath: "/in", limits: L, ...req }, async (e) => { events.push(e); await sink?.(e); });
  return events;
}
const files = (ev) => ev.filter((e) => e.type === "file").map((e) => e.file);
const end = (ev) => ev.at(-1);

describe("hashing and framing", () => {
  test("hash vectors, any chunk split, exactly one terminal end", async () => {
    const data = Buffer.from("abc");
    for (const splits of [[3], [1, 1, 1], [2, 1], [0, 3]]) {
      const ev = await run(deps([file("m/a.txt", data, { splits })]));
      assert.equal(files(ev)[0].sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
      assert.deepEqual(end(ev), { type: "end", outcome: "observed" });
      assert.equal(ev.filter((e) => e.type === "end").length, 1);
    }
    const empty = await run(deps([file("e", Buffer.alloc(0))]));
    assert.equal(files(empty)[0].sha256, sha(Buffer.alloc(0)));
    assert.equal(files(empty)[0].size, 0);
  });

  test("wire shape: safe numbers, relative NFC paths, findings array, boolean incomplete", async () => {
    const ev = await run(deps([dir("caf\u0065\u0301"), file("caf\u0065\u0301/m\u00e9.txt", Buffer.from("hi"))]));
    const f = files(ev)[0];
    assert.equal(f.path, "caf\u00e9/m\u00e9.txt");
    assert.equal(typeof f.size, "number");
    assert.deepEqual(f.findings, []);
    assert.equal(f.incomplete, false);
    JSON.stringify(ev);
    const prog = ev.filter((e) => e.type === "progress");
    assert.equal(prog.at(-1).phase, "done");
    assert.equal(prog.at(-1).bytesRead, 2);
    assert.equal(typeof prog.at(-1).declaredBytes, "number");
  });

  test("short and overlong streams reject; stream is cancelled", async () => {
    const m = file("a.txt", Buffer.from("abcd"), { declared: 5 });
    let ev = await run(deps([m]));
    assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/short-read" });
    assert.equal(m.s.cancelled, true);
    assert.equal(files(ev).length, 0);
    const o = file("a.txt", Buffer.from("abcdef"), { declared: 5, splits: [3, 3] });
    ev = await run(deps([o]));
    assert.equal(end(ev).reason, "inspection/overlong-read");
    assert.equal(o.s.cancelled, true);
  });

  test("chunk larger than maxReadChunkBytes rejects", async () => {
    const limits = { ...L, maxReadChunkBytes: 4 };
    const ev = await run(deps([file("a", Buffer.alloc(10), { splits: [10] })]), { limits });
    assert.equal(end(ev).reason, "inspection/chunk-too-large");
  });

  test("declared sizes beyond limits reject before reading", async () => {
    const limits = { ...L, maxFileBytes: 10n };
    let opened = false;
    const m = { path: vp("a"), kind: "file", declaredBytes: 11n, openStream: () => { opened = true; } };
    const ev = await run(deps([m]), { limits });
    assert.equal(end(ev).reason, "intake/entry-too-large");
    assert.equal(opened, false);
  });
});

describe("members and paths", () => {
  test("links and specials are rejected", async () => {
    for (const [kind, reason] of [["link", "intake/link-rejected"], ["special", "intake/special-file-rejected"]]) {
      const ev = await run(deps([{ path: vp("l"), kind, declaredBytes: 0n, linkTarget: "/etc/passwd" }]));
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason });
    }
  });
  test("forged ValidatedPath is revalidated", async () => {
    const forged = { raw: "a/../b", normalized: "b", segments: ["b"], depth: 1 };
    const ev = await run(deps([{ path: forged, kind: "file", declaredBytes: 0n, openStream: () => stream(Buffer.alloc(0)) }]));
    assert.equal(end(ev).reason, "intake/path-traversal");
    const lying = { ...vp("a/b"), normalized: "x/y" };
    const ev2 = await run(deps([{ path: lying, kind: "file", declaredBytes: 0n, openStream: () => stream(Buffer.alloc(0)) }]));
    assert.equal(end(ev2).reason, "intake/path-ambiguous");
  });
  test("nested valid paths and directories in any order", async () => {
    const ev = await run(deps([file("a/b/c.txt", Buffer.from("1")), dir("a"), dir("a/b"), file("a/d.txt", Buffer.from("2"))]));
    assert.equal(end(ev).outcome, "observed");
    assert.deepEqual(files(ev).map((f) => f.path), ["a/b/c.txt", "a/d.txt"]);
  });
  test("collisions: NFC in both orders, duplicate, file/prefix, dir/file", async () => {
    const nfd = "caf\u0065\u0301", nfc = "caf\u00e9";
    for (const [x, y] of [[nfd, nfc], [nfc, nfd], [nfc, nfc]]) {
      const ev = await run(deps([file(x, Buffer.from("1")), file(y, Buffer.from("2"))]));
      assert.equal(end(ev).reason, "intake/path-collision");
    }
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), file("a/b", Buffer.from("2"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([file("a/b", Buffer.from("2")), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), dir("a")]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), file("a/b", Buffer.from("1")), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), dir("a")]))).reason, "intake/path-collision");
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), dir("a/b")]))).reason, "intake/path-clash");
  });
  test("PathRegistry: failed registration changes nothing; counts", () => {
    const r = new PathRegistry();
    r.register(vp("a"));
    assert.throws(() => r.register(vp("a/b/c")), (e) => e.code === "intake/path-clash");
    r.registerDirectory(vp("x/y"));
    r.register(vp("x/z"));
    r.registerDirectory(vp("x"));
    assert.throws(() => r.registerDirectory(vp("x")), (e) => e.code === "intake/path-collision");
    assert.equal(r.size, 2);
  });
  test("path validation: NUL, lone surrogate, normalized length", () => {
    assert.throws(() => vp("a\u0000b"), (e) => e.code === "intake/path-ambiguous");
    assert.throws(() => vp("a\ud800b"), (e) => e.code === "intake/path-invalid-utf8");
    assert.doesNotThrow(() => vp("a\ud83d\ude00b"));
    // U+0344 (2 bytes) NFC-expands to U+0308 U+0301 (4 bytes)
    assert.doesNotThrow(() => vp("\u0344", { ...L, maxPathBytes: 4 }));
    assert.throws(() => vp("\u0344", { ...L, maxPathBytes: 3 }), (e) => e.code === "intake/path-too-long");
    assert.throws(() => vp("\u0344\u0344", { ...L, maxPathBytes: 5 }), (e) => e.code === "intake/path-too-long");
  });
  test("entry count above maxEntries rejects", async () => {
    const limits = { ...L, maxEntries: 2 };
    const ev = await run(deps([dir("a"), dir("b"), dir("c")]), { limits });
    assert.equal(end(ev).reason, "intake/too-many-entries");
  });
});

describe("classification and scanners", () => {
  const enc = (s) => new Uint8Array(Buffer.from(s, "latin1"));
  test("classifyFile", () => {
    const none = new Uint8Array(0);
    assert.equal(classifyFile("m/x.safetensors", none, L), "safetensors");
    assert.equal(classifyFile("x.gguf", none, L), "gguf");
    assert.equal(classifyFile("x", enc("GGUF\u0003\u0000\u0000\u0000"), L), "gguf");
    assert.equal(classifyFile("x.PKL", none, L), "pickle");
    assert.equal(classifyFile("x.pt", enc("PK\u0003\u0004"), L), "torch-zip");
    assert.equal(classifyFile("pytorch_model.bin", enc("\u0080\u0002}"), L), "pickle");
    assert.equal(classifyFile("tok.bin", enc("\u0001\u0002\u0003"), L), "opaque");
    assert.equal(classifyFile("w.tar.gz", none, L), "container");
    assert.equal(classifyFile("w.dat", enc("\u001f\u008b\b"), L), "container");
    assert.equal(classifyFile("w.dat", enc("PK\u0003\u0004"), L), "container");
    const st = Buffer.alloc(16); st.writeBigUInt64LE(100n, 0); st[8] = 0x7b;
    assert.equal(classifyFile("w", st, L), "safetensors");
    st.writeBigUInt64LE(1n << 40n, 0);
    assert.equal(classifyFile("w", st, L), "opaque");
    assert.equal(classifyFile("readme.txt", enc("hello"), L), "opaque");
  });

  test("scanner is fed the same single stream as the hash; findings relayed, entries not", async () => {
    const body = Buffer.concat([Buffer.from([0x80, 2]), Buffer.alloc(40, 7)]);
    const d = deps([file("w.pkl", body, { splits: [1, 5, 36] })]);
    const ev = await run(d);
    assert.deepEqual(d.log.map((x) => x[1]), [1, 5, 36]);
    const f = files(ev)[0];
    assert.equal(f.sha256, sha(body));
    assert.ok(f.findings.some((x) => x.kind === "pickle-import" && x.detail === "os.system"));
    assert.ok(!JSON.stringify(f).includes("entries"));
    assert.equal(ev.filter((e) => e.type === "progress").at(-1).phase, "done");
    const st = await run(deps([file("a.safetensors", Buffer.from("12345678{}"))]));
    assert.equal(files(st)[0].findings[0].kind, "tensor-header");
    assert.match(files(st)[0].findings[0].detail, /tensors=1/);
  });

  test("scanner errors: policy code kept, others generic; no file event", async () => {
    const boom = (code) => () => ({ push() { throw Object.assign(new Error("x"), { code }); }, finish() { return {}; } });
    let ev = await run(deps([file("a.gguf", Buffer.from("GGUFxxxx"))], { createGgufScanner: boom("intake/header-too-large") }));
    assert.equal(end(ev).reason, "intake/header-too-large");
    ev = await run(deps([file("a.gguf", Buffer.from("GGUFxxxx"))], { createGgufScanner: boom(undefined) }));
    assert.equal(end(ev).reason, "inspection/scanner-failed");
    const badFinish = () => ({ push() {}, finish() { return null; } });
    ev = await run(deps([file("a.pkl", Buffer.from("zz"))], { createPickleScanner: badFinish }));
    assert.equal(end(ev).reason, "inspection/scanner-failed");
    assert.equal(files(ev).length, 0);
  });

  test("truncated pickle and torch zip are incomplete, not safe", async () => {
    const d = deps([file("a.pkl", Buffer.from("zz"))], {
      createPickleScanner: () => ({ push() {}, finish: () => ({ opcodeCount: 1, scannedBytes: 2n, truncated: true, findings: [] }) }),
    });
    const f = files(await run(d))[0];
    assert.equal(f.incomplete, true);
    assert.ok(f.findings.some((x) => x.kind === "pickle-scan-truncated"));
    const z = files(await run(deps([file("m.pt", Buffer.from("PK\u0003\u0004rest"))])))[0];
    assert.equal(z.incomplete, true);
    assert.equal(z.findings[0].kind, "nested-container-unscanned");
  });

  test("nested containers fail closed", async () => {
    for (const name of ["a.zip", "a.tar", "a.tgz", "a.gz"]) {
      const ev = await run(deps([file(name, Buffer.from("PK\u0003\u0004"))]));
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/unsupported-container" });
    }
  });

  test("findings are bounded to fit a checkpoint", async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ kind: "k".repeat(200) + i, detail: "d".repeat(5000) }));
    const d = deps([file("a.pkl", Buffer.from("zz"))], {
      createPickleScanner: () => ({ push() {}, finish: () => ({ opcodeCount: 1, scannedBytes: 2n, truncated: false, findings: many }) }),
    });
    const f = files(await run(d))[0];
    assert.ok(f.findings.length <= 64);
    assert.ok(f.findings.every((x) => x.kind.length <= 64 && x.detail.length <= 512));
    assert.ok(Buffer.byteLength(JSON.stringify(f)) < 64 * 1024);
    assert.equal(f.incomplete, true);
    const tiny = await run(d, { output: { maxFileEventBytes: 300 } });
    assert.ok(Buffer.byteLength(JSON.stringify(files(tiny)[0])) <= 300);
  });

  test("total retained output is capped", async () => {
    const ms = [file("a", Buffer.from("1")), file("b", Buffer.from("2")), file("c", Buffer.from("3"))];
    const ev = await run(deps(ms), { output: { maxRetainedOutputBytes: 250 } });
    assert.equal(end(ev).reason, "inspection/output-too-large");
    assert.ok(files(ev).length < 3);
  });
});

describe("progress, backpressure, cancellation, cleanup", () => {
  test("progress is throttled by bytes and time", async () => {
    let t = 0;
    const limits = { ...L, maxReadChunkBytes: 10 };
    const body = Buffer.alloc(100);
    const m = file("a", body, { splits: Array(10).fill(10) });
    const ev = await run(deps([m], { now: () => (t += 100) }), { limits, output: { progressIntervalBytes: 30, progressIntervalMs: 0 } });
    const reads = ev.filter((e) => e.type === "progress").map((e) => e.bytesRead);
    assert.deepEqual(reads, [0, 30, 60, 90, 100]);
    const quiet = await run(deps([file("a", body, { splits: Array(10).fill(10) })], { now: () => 0 }), { limits, output: { progressIntervalBytes: 1, progressIntervalMs: 1000 } });
    assert.deepEqual(quiet.filter((e) => e.type === "progress").map((e) => e.bytesRead), [0, 100]);
  });

  test("events are awaited in order (backpressure)", async () => {
    let busy = false, overlap = false;
    const ev = await run(deps([file("a", Buffer.from("1")), file("b", Buffer.from("2"))]), {}, async () => {
      if (busy) overlap = true;
      busy = true;
      await new Promise((r) => setTimeout(r, 2));
      busy = false;
    });
    assert.equal(overlap, false);
    assert.equal(end(ev).outcome, "observed");
  });

  test("a slow sink delays reading the next chunk", async () => {
    const order = [];
    const m = file("a", Buffer.alloc(30), { streamObj: stream(Buffer.alloc(30), [10, 10, 10], { before: (at) => order.push(`read${at}`) }) });
    await run(deps([m]), { limits: { ...L, maxReadChunkBytes: 10 }, output: { progressIntervalBytes: 1, progressIntervalMs: 0 } }, async (e) => { order.push(e.type); await new Promise((r) => setTimeout(r, 1)); });
    assert.ok(order.indexOf("progress") < order.indexOf("read20"), order.join());
  });

  test("cancellation mid-stream rejects with cancelled, cancels stream and releases input", async () => {
    let cancelled = false;
    const token = { get isCancelled() { return cancelled; }, throwIfCancelled() { if (cancelled) throw new Error("cancelled"); } };
    const s = stream(Buffer.alloc(30), [10, 10, 10], { before: (at) => { if (at === 10) cancelled = true; } });
    const m = file("a", Buffer.alloc(30), { streamObj: s });
    let released = false;
    const d = deps([m, file("b", Buffer.from("x"))], {
      withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { released = true; } },
    });
    const ev = await run(d, { token, limits: { ...L, maxReadChunkBytes: 10 } });
    assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/cancelled" });
    assert.equal(s.cancelled, true);
    assert.equal(released, true);
    assert.equal(files(ev).length, 0);
  });

  test("reader failure and thrown stream errors reject without leaking", async () => {
    const m = file("a", Buffer.alloc(4), { streamObj: { chunks: () => (async function* () { throw new Error("EIO"); })(), cancel: async () => {} } });
    assert.equal(end(await run(deps([m]))).reason, "inspection/reader-failed");
    const d = deps([], { readDirectory: () => (async function* () { throw Object.assign(new Error("z"), { code: "intake/compression-ratio" }); })() });
    assert.equal(end(await run(d)).reason, "intake/compression-ratio");
  });

  test("end comes after input release and the stability check; instability rejects", async () => {
    const order = [];
    const d = deps([file("a", Buffer.from("1"))], {
      withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { order.push("release"); } },
      checkSourceStable: () => { order.push("stable"); },
    });
    await run(d, {}, (e) => { if (e.type === "end") order.push("end"); });
    assert.deepEqual(order, ["stable", "release", "end"]);
    const bad = await run(deps([file("a", Buffer.from("1"))], { checkSourceStable: () => { throw new Error("mtime"); } }));
    assert.deepEqual(end(bad), { type: "end", outcome: "rejected", reason: "inspection/source-changed" });
  });

  test("input kinds route to the right reader; unsupported handle rejects", async () => {
    const seen = [];
    const mk = (kind) => deps([], {
      withInput: async (_p, _l, use) => use({ kind, root: kind === "directory" ? { directoryPath: "/x" } : { sizeBytes: 1n } }),
      readTar: () => { seen.push("tar"); return (async function* () {})(); },
      readZip: () => { seen.push("zip"); return (async function* () {})(); },
    });
    for (const k of ["tar", "zip", "directory"]) assert.equal(end(await run(mk(k))).outcome, "observed");
    assert.deepEqual(seen, ["tar", "zip"]);
    assert.equal(end(await run(mk("iso"))).reason, "inspection/invalid-input");
    assert.equal(end(await run(deps([]), { inputPath: "" })).reason, "inspection/invalid-input");
  });

  test("withInput early rejection surfaces its code", async () => {
    const d = deps([], { withInput: async () => { throw Object.assign(new Error("big"), { code: "intake/package-too-large" }); } });
    assert.equal(end(await run(d)).reason, "intake/package-too-large");
  });

  test("a throwing sink propagates instead of being swallowed", async () => {
    await assert.rejects(run(deps([file("a", Buffer.from("1"))]), {}, () => { throw new Error("sink"); }), /sink/);
  });
});

describe("heap stays flat as size grows (sparse generated stream)", () => {
  test("hashing 64 MiB vs 1 GiB uses similar heap", async () => {
    async function measure(total) {
      const chunk = Buffer.alloc(1 << 20);
      const limits = { ...L, maxReadChunkBytes: 1 << 20 };
      const s = { chunks: () => (async function* () { for (let i = 0; i < total / chunk.length; i += 1) yield chunk; })(), cancel: async () => {} };
      const m = { path: vp("big.bin"), kind: "file", declaredBytes: BigInt(total), openStream: () => s };
      global.gc?.();
      let peak = process.memoryUsage().heapUsed;
      const ev = [];
      await inspectPackage(deps([m]), { inputPath: "/i", limits }, (e) => { ev.push(e); peak = Math.max(peak, process.memoryUsage().heapUsed); });
      assert.equal(end(ev).outcome, "observed");
      return peak;
    }
    const small = await measure(64 << 20);
    const large = await measure(1 << 30);
    assert.ok(large - small < 32 * 1024 * 1024, `heap grew ${(large - small) / 1048576} MiB`);
  });
});
