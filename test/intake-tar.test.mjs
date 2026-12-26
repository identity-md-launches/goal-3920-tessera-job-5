import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { DEFAULT_INTAKE_LIMITS, IntakeError } from "../dist/intake/policy.js";
import { readTar } from "../dist/intake/tar.js";

const block = 512;
function octal(target, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0") + "\0";
  Buffer.from(text, "ascii").copy(target, offset, 0, length);
}
function entry(name, data = Buffer.alloc(0), type = "0") {
  const h = Buffer.alloc(block);
  Buffer.from(name, "utf8").copy(h, 0, 0, 100);
  octal(h, 100, 8, 0o644); octal(h, 108, 8, 0); octal(h, 116, 8, 0);
  octal(h, 124, 12, data.length); octal(h, 136, 12, 0);
  h.fill(32, 148, 156); h[156] = type.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(h, 257); Buffer.from("00", "ascii").copy(h, 263);
  let sum = 0; for (const byte of h) sum += byte;
  octal(h, 148, 8, sum);
  const pad = Buffer.alloc((block - data.length % block) % block);
  return Buffer.concat([h, data, pad]);
}
function archive(...entries) { return Buffer.concat([...entries, Buffer.alloc(block * 2)]); }
function source(bytes, split = 37) {
  return {
    sizeBytes: BigInt(bytes.length),
    async read(position, length) { return new Uint8Array(bytes.subarray(Number(position), Number(position) + Math.min(length, split))); },
    async close() {},
  };
}
async function collect(bytes, limits = DEFAULT_INTAKE_LIMITS) {
  const members = [];
  for await (const member of readTar(source(bytes), limits)) {
    let data = Buffer.alloc(0);
    if (member.openStream) for await (const part of member.openStream().chunks()) data = Buffer.concat([data, part]);
    members.push({ path: member.path.normalized, kind: member.kind, declaredBytes: member.declaredBytes, data });
  }
  return members;
}
const limits = (overrides = {}) => ({ ...DEFAULT_INTAKE_LIMITS, ...overrides });
const rejectsCode = async (promise, code) => assert.rejects(promise, (e) => e instanceof IntakeError && e.code === code);

test("reads regular files and directory entries over arbitrarily split source reads", async () => {
  const got = await collect(archive(entry("dir/", Buffer.alloc(0), "5"), entry("dir/a.bin", Buffer.from("abc"))));
  assert.deepEqual(got.map(({ path, kind, data }) => [path, kind, data.toString()]), [["dir", "directory", ""], ["dir/a.bin", "file", "abc"]]);
});

test("detects gzip by magic and streams members", async () => {
  const bytes = gzipSync(archive(entry("model.bin", Buffer.from("tensor data"))));
  const got = await collect(bytes);
  assert.equal(got[0].data.toString(), "tensor data");
  await rejectsCode(collect(Buffer.concat([bytes, Buffer.from("trailing")])), "intake/path-ambiguous");
});

test("caps gzip optional header metadata before decompression", async () => {
  const plain = gzipSync(archive(entry("a", Buffer.from("x"))));
  const withName = Buffer.concat([plain.subarray(0, 10), Buffer.from("header-name\0"), plain.subarray(10)]);
  withName[3] = 8;
  await rejectsCode(collect(withName, limits({ maxMetadataBytes: 20n })), "intake/metadata-too-large");
});

test("supports bounded local PAX path and size records, and rejects other PAX keys", async () => {
  const record = (key, value) => {
    let length = Buffer.byteLength(`${key}=${value}\n`) + 2;
    while (true) { const next = Buffer.byteLength(`${length} ${key}=${value}\n`); if (next === length) return Buffer.from(`${length} ${key}=${value}\n`); length = next; }
  };
  const pax = Buffer.concat([record("path", "renamed/model.bin"), record("size", "3")]);
  const got = await collect(archive(entry("PaxHeaders/file", pax, "x"), entry("file", Buffer.from("abc"))));
  assert.equal(got[0].path, "renamed/model.bin");
  assert.equal(got[0].data.toString(), "abc");
  await rejectsCode(collect(archive(entry("PaxHeaders/file", record("GNU.sparse.map", "0"), "x"), entry("file"))), "intake/path-ambiguous");
});

test("rejects traversal, links, unsupported extensions and malformed checksum", async () => {
  await rejectsCode(collect(archive(entry("../escape", Buffer.from("x")))), "intake/path-traversal");
  await rejectsCode(collect(archive(entry("link", Buffer.from("target"), "2"))), "intake/link-rejected");
  await rejectsCode(collect(archive(entry("gnu", Buffer.from("x"), "L"))), "intake/path-ambiguous");
  const corrupt = archive(entry("ok", Buffer.from("x"))); corrupt[0] ^= 1;
  await rejectsCode(collect(corrupt), "intake/path-ambiguous");
});

test("rejects gzip expansion above the configured ratio and corrupt or truncated streams", async () => {
  const compressed = gzipSync(archive(entry("zeros", Buffer.alloc(8000))));
  await rejectsCode(collect(compressed, limits({ maxCompressionRatio: 1 })), "intake/compression-ratio");
  const crcBad = Buffer.from(gzipSync(archive(entry("x", Buffer.from("data"))))); crcBad[crcBad.length - 8] ^= 0x80;
  await rejectsCode(collect(crcBad), "intake/path-ambiguous");
  const truncated = archive(entry("x", Buffer.from("data"))).subarray(0, 700);
  await rejectsCode(collect(truncated), "intake/path-ambiguous");
});

test("enforces exact and plus-one member, entry-count and metadata limits", async () => {
  const bytes = archive(entry("a", Buffer.from("1234")));
  assert.equal((await collect(bytes, limits({ maxFileBytes: 4n, maxPackageBytes: 4n }))).length, 1);
  await rejectsCode(collect(bytes, limits({ maxFileBytes: 3n, maxPackageBytes: 4n })), "intake/entry-too-large");
  await rejectsCode(collect(archive(entry("a", Buffer.from("12")), entry("b", Buffer.from("34"))), limits({ maxFileBytes: 3n, maxPackageBytes: 3n })), "intake/package-too-large");
  await rejectsCode(collect(archive(entry("a"), entry("b")), limits({ maxEntries: 1 })), "intake/too-many-entries");
  await rejectsCode(collect(bytes, limits({ maxMetadataBytes: 511n })), "intake/metadata-too-large");
});

test("refuses to advance when a member stream is skipped or read only in part", async () => {
  const it = readTar(source(archive(entry("a", Buffer.from("1234")), entry("b")) ), DEFAULT_INTAKE_LIMITS)[Symbol.asyncIterator]();
  const first = await it.next();
  await assert.rejects(it.next(), IntakeError);
  const it2 = readTar(source(archive(entry("a", Buffer.from("1234")), entry("b")) ), DEFAULT_INTAKE_LIMITS)[Symbol.asyncIterator]();
  const member = (await it2.next()).value;
  for await (const _chunk of member.openStream().chunks()) break;
  await assert.rejects(it2.next(), IntakeError);
  assert.equal(first.value.path.normalized, "a");
});

test("rejects non-zero member padding and trailing non-zero material", async () => {
  const member = entry("a", Buffer.from("x")); member[513] = 4;
  await rejectsCode(collect(archive(member)), "intake/path-ambiguous");
  const tail = Buffer.concat([archive(entry("a")), Buffer.from("x")]);
  await rejectsCode(collect(tail), "intake/path-ambiguous");
});

