/** Sequential, bounded tar and gzip-tar reader. Archive content is only yielded as streams. */

import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { createPackageAccounting, IntakeError, type IntakeLimits } from "./policy.js";
import { validateEntryPath } from "./paths.js";
import type { BoundedByteStream, CancellationToken, IntakeMember, ReadTar, SizedRandomAccessSource } from "./ports.js";

const BLOCK = 512;
const decoder = new TextDecoder("utf-8", { fatal: true });

function bad(code: ConstructorParameters<typeof IntakeError>[0], message: string, details?: ConstructorParameters<typeof IntakeError>[2]): never {
  throw new IntakeError(code, message, details);
}

function decodeField(bytes: Uint8Array, label: string): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  for (let i = end; i < bytes.length; i += 1) if (bytes[i] !== 0 && bytes[i] !== 32) bad("intake/path-invalid-utf8", `invalid ${label} field padding`);
  try { return decoder.decode(bytes.subarray(0, end)); }
  catch { return bad("intake/path-invalid-utf8", `${label} is not valid UTF-8`); }
}

function parseNumber(bytes: Uint8Array, label: string): bigint {
  if (bytes.length > 0 && (bytes[0]! & 0x80) !== 0) {
    if ((bytes[0]! & 0x40) !== 0) bad("intake/path-ambiguous", `negative base-256 ${label} is unsupported`);
    let value = BigInt(bytes[0]! & 0x3f);
    for (let i = 1; i < bytes.length; i += 1) value = value * 256n + BigInt(bytes[i]!);
    return value;
  }
  let text = "";
  for (const byte of bytes) {
    if (byte === 0 || byte === 32) continue;
    if (byte < 48 || byte > 55) bad("intake/path-ambiguous", `invalid octal ${label}`);
    text += String.fromCharCode(byte);
  }
  return text === "" ? 0n : BigInt(`0o${text}`);
}

function headerString(header: Uint8Array, start: number, length: number, label: string): string {
  return decodeField(header.subarray(start, start + length), label);
}

function checkChecksum(header: Uint8Array): void {
  const expected = parseNumber(header.subarray(148, 156), "checksum");
  let sum = 0n;
  for (let i = 0; i < BLOCK; i += 1) sum += BigInt(i >= 148 && i < 156 ? 32 : header[i]!);
  if (sum !== expected) bad("intake/path-ambiguous", "tar header checksum mismatch", { expected: expected.toString(), actual: sum.toString() });
}

class ArchiveReader {
  #iterator: AsyncIterator<Uint8Array>;
  #buffer = new Uint8Array(0);
  #ended = false;
  #gzip: ReturnType<typeof createGunzip> | undefined;
  #expanded = 0n;
  #limits: IntakeLimits;
  #token?: CancellationToken;

  constructor(chunks: AsyncIterable<Uint8Array>, limits: IntakeLimits, token?: CancellationToken, gzip?: ReturnType<typeof createGunzip>, compressed?: { compressed: bigint }) {
    this.#iterator = chunks[Symbol.asyncIterator](); this.#limits = limits; this.#token = token; this.#gzip = gzip; this.#compressedState = compressed;
  }
  #compressedState?: { compressed: bigint };

  async #fill(want: number): Promise<void> {
    while (this.#buffer.length < want && !this.#ended) {
      this.#token?.throwIfCancelled();
      let item: IteratorResult<Uint8Array>;
      try { item = await this.#iterator.next(); }
      catch (error) {
        if (error instanceof IntakeError) throw error;
        bad("intake/path-ambiguous", "gzip stream is corrupt or truncated");
      }
      if (item.done) { this.#ended = true; break; }
      const chunk = item.value;
      if (chunk.length > this.#limits.maxReadChunkBytes) bad("intake/path-ambiguous", "archive source exceeded maxReadChunkBytes");
      if (this.#gzip) {
        this.#expanded += BigInt(chunk.length);
        const compressedBytes = this.#compressedState?.compressed ?? 0n;
        const denominator = compressedBytes > 0n ? compressedBytes : 1n;
        const ratioCap = this.#limits.maxCompressionRatio > Number.MAX_SAFE_INTEGER
          ? undefined
          : BigInt(Math.ceil(this.#limits.maxCompressionRatio));
        if (ratioCap !== undefined && this.#expanded > denominator * ratioCap) {
          bad("intake/compression-ratio", "gzip expansion exceeds maxCompressionRatio", { expanded: this.#expanded.toString(), compressed: compressedBytes.toString(), limit: this.#limits.maxCompressionRatio });
        }
      }
      const joined = new Uint8Array(this.#buffer.length + chunk.length);
      joined.set(this.#buffer); joined.set(chunk, this.#buffer.length); this.#buffer = joined;
    }
  }

  async read(length: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.#limits.maxReadChunkBytes) bad("intake/limit-invalid", "invalid bounded archive read length", { length });
    await this.#fill(length);
    const count = Math.min(length, this.#buffer.length);
    const result = this.#buffer.slice(0, count);
    this.#buffer = this.#buffer.slice(count);
    return result;
  }

  async exact(length: number): Promise<Uint8Array> {
    const result = await this.read(length);
    if (result.length !== length) bad("intake/path-ambiguous", "truncated tar stream", { expected: length, actual: result.length });
    return result;
  }

  async drainZeroes(accounting: ReturnType<typeof createPackageAccounting>): Promise<void> {
    while (true) {
      const chunk = await this.read(this.#limits.maxReadChunkBytes);
      if (chunk.length === 0) return;
      accounting.addMetadataBytes(BigInt(chunk.length));
      for (const byte of chunk) if (byte !== 0) bad("intake/path-ambiguous", "non-zero data follows tar end markers");
    }
  }

  async close(): Promise<void> {
    try { await this.#iterator.return?.(); } finally { this.#gzip?.destroy(); }
  }
}

function sourceChunks(source: SizedRandomAccessSource, limits: IntakeLimits, token?: CancellationToken): AsyncIterable<Uint8Array> {
  return { async *[Symbol.asyncIterator]() {
    let position = 0n;
    while (position < source.sizeBytes) {
      token?.throwIfCancelled();
      const remaining = source.sizeBytes - position;
      const amount = Number(remaining > BigInt(limits.maxReadChunkBytes) ? BigInt(limits.maxReadChunkBytes) : remaining);
      const chunk = await source.read(position, amount, token);
      if (chunk.length === 0 || chunk.length > amount) bad("intake/path-ambiguous", "source changed or violated bounded read contract");
      position += BigInt(chunk.length);
      yield chunk;
    }
  } };
}

async function sourceExact(source: SizedRandomAccessSource, position: bigint, length: number, token?: CancellationToken): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    token?.throwIfCancelled();
    const part = await source.read(position + BigInt(done), length - done, token);
    if (part.length === 0 || part.length > length - done) bad("intake/path-ambiguous", "truncated or changing gzip header");
    out.set(part, done); done += part.length;
  }
  return out;
}

/** Validate optional RFC 1952 fields before zlib sees them, charging all metadata first. */
async function checkGzipHeader(source: SizedRandomAccessSource, limits: IntakeLimits, accounting: ReturnType<typeof createPackageAccounting>, token?: CancellationToken): Promise<void> {
  const base = await sourceExact(source, 0n, 10, token);
  if (base[0] !== 0x1f || base[1] !== 0x8b || base[2] !== 8 || (base[3]! & 0xe0) !== 0) bad("intake/path-ambiguous", "invalid gzip header");
  accounting.addMetadataBytes(10n);
  let position = 10n;
  const flags = base[3]!;
  if ((flags & 4) !== 0) {
    const xlenBytes = await sourceExact(source, position, 2, token); position += 2n;
    const xlen = BigInt(xlenBytes[0]! | (xlenBytes[1]! << 8));
    accounting.addMetadataBytes(2n + xlen);
    if (position + xlen > source.sizeBytes) bad("intake/path-ambiguous", "truncated gzip extra field");
    position += xlen;
  }
  for (const flag of [8, 16]) {
    if ((flags & flag) === 0) continue;
    let terminated = false;
    while (!terminated) {
      const remaining = limits.maxMetadataBytes - accounting.totalMetadataBytes;
      if (remaining <= 0n) bad("intake/metadata-too-large", "gzip name/comment exceeds metadata limit");
      const count = Number(remaining > BigInt(limits.maxReadChunkBytes) ? BigInt(limits.maxReadChunkBytes) : remaining);
      const part = await sourceExact(source, position, count, token);
      const nul = part.indexOf(0);
      const consumed = nul < 0 ? part.length : nul + 1;
      accounting.addMetadataBytes(BigInt(consumed)); position += BigInt(consumed); terminated = nul >= 0;
      if (!terminated && BigInt(part.length) < remaining) bad("intake/path-ambiguous", "truncated gzip name/comment");
    }
  }
  if ((flags & 2) !== 0) { await sourceExact(source, position, 2, token); accounting.addMetadataBytes(2n); }
}

async function* gzipChunks(source: SizedRandomAccessSource, limits: IntakeLimits, token: CancellationToken | undefined, state: { compressed: bigint }, gunzip: ReturnType<typeof createGunzip>): AsyncIterable<Uint8Array> {
  const input = Readable.from((async function* () {
    for await (const chunk of sourceChunks(source, limits, token)) { state.compressed += BigInt(chunk.length); yield chunk; }
  })(), { objectMode: false, highWaterMark: limits.maxReadChunkBytes });
  input.pipe(gunzip);
  try {
    for await (const chunk of gunzip) {
      token?.throwIfCancelled();
      const bytes = chunk as Uint8Array;
      for (let offset = 0; offset < bytes.length; offset += limits.maxReadChunkBytes) yield bytes.subarray(offset, Math.min(bytes.length, offset + limits.maxReadChunkBytes));
    }
  } finally { input.destroy(); gunzip.destroy(); }
}

function parsePax(data: Uint8Array): Map<string, string> {
  const values = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    let space = offset;
    while (space < data.length && data[space] !== 32) space += 1;
    if (space === data.length) bad("intake/path-ambiguous", "malformed PAX record length");
    const lengthText = String.fromCharCode(...data.subarray(offset, space));
    if (!/^[1-9][0-9]*$/.test(lengthText)) bad("intake/path-ambiguous", "malformed PAX record length");
    const recordLength = Number(lengthText);
    if (!Number.isSafeInteger(recordLength) || recordLength <= space - offset + 2 || offset + recordLength > data.length) bad("intake/path-ambiguous", "PAX record exceeds extension payload");
    let record: string;
    try { record = decoder.decode(data.subarray(space + 1, offset + recordLength)); }
    catch { bad("intake/path-invalid-utf8", "PAX record is not valid UTF-8"); }
    if (!record.endsWith("\n")) bad("intake/path-ambiguous", "PAX record lacks newline");
    const equals = record.indexOf("=");
    if (equals < 1) bad("intake/path-ambiguous", "malformed PAX key/value");
    const key = record.slice(0, equals); const value = record.slice(equals + 1, -1);
    if (key !== "path" && key !== "size") bad("intake/path-ambiguous", "unsupported PAX extension", { key });
    if (values.has(key)) bad("intake/path-ambiguous", "duplicate PAX key", { key });
    values.set(key, value); offset += recordLength;
  }
  return values;
}

function paxSize(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) bad("intake/path-ambiguous", "invalid PAX size");
  return BigInt(value);
}

export const readTar: ReadTar = async function* (source, limits, token) {
  const accounting = createPackageAccounting(limits);
  const first = await source.read(0n, 2, token);
  if (first.length < 2) bad("intake/path-ambiguous", "truncated archive input");
  const gzip = first[0] === 0x1f && first[1] === 0x8b;
  if (gzip) await checkGzipHeader(source, limits, accounting, token);
  const gunzip = gzip ? createGunzip({ chunkSize: limits.maxReadChunkBytes }) : undefined;
  const compressed = { compressed: 0n };
  const rawChunks = gzip ? gzipChunks(source, limits, token, compressed, gunzip!) : sourceChunks(source, limits, token);
  const reader = new ArchiveReader(rawChunks, limits, token, gunzip, compressed);
  // The two-byte probe is repeated by the source iterator; no source position or archive byte is lost.
  let pax: Map<string, string> | undefined;
  let activeComplete = true;
  try {
    while (true) {
      token?.throwIfCancelled();
      if (!activeComplete) bad("intake/path-ambiguous", "previous tar member stream was skipped or not fully consumed");
      const header = await reader.read(BLOCK);
      if (header.length === 0) bad("intake/path-ambiguous", "tar is missing end markers");
      if (header.length !== BLOCK) bad("intake/path-ambiguous", "truncated tar header");
      accounting.addMetadataBytes(512n);
      if (header.every((byte) => byte === 0)) {
        if (pax) bad("intake/path-ambiguous", "PAX extension is not followed by an entry");
        const second = await reader.exact(BLOCK); accounting.addMetadataBytes(512n);
        if (second.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "tar has only one end marker");
        await reader.drainZeroes(accounting);
        return;
      }
      checkChecksum(header);
      const magic = header.subarray(257, 263);
      const legacy = magic.every((byte) => byte === 0);
      const ustar = Buffer.from(magic).equals(Buffer.from("ustar\0", "binary")) || Buffer.from(magic).equals(Buffer.from("ustar ", "binary"));
      if (!legacy && !ustar) bad("intake/path-ambiguous", "unsupported tar format marker");
      const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);
      const rawHeaderPath = headerString(header, 0, 100, "path");
      const prefix = headerString(header, 345, 155, "prefix");
      accounting.addMetadataBytes(BigInt(Buffer.byteLength(rawHeaderPath, "utf8") + Buffer.byteLength(prefix, "utf8")));
      const headerPath = prefix ? `${prefix}/${rawHeaderPath}` : rawHeaderPath;
      let size = parseNumber(header.subarray(124, 136), "size");
      for (const [offset, length, label] of [[100, 8, "mode"], [108, 8, "uid"], [116, 8, "gid"], [136, 12, "mtime"]] as const) {
        parseNumber(header.subarray(offset, offset + length), label);
      }
      if (type === "3" || type === "4" || type === "6") {
        parseNumber(header.subarray(329, 337), "device major");
        parseNumber(header.subarray(337, 345), "device minor");
      }

      if (type === "x") {
        if (pax) bad("intake/path-ambiguous", "stacked PAX extensions are unsupported");
        if (size > limits.maxMetadataBytes || size > BigInt(Number.MAX_SAFE_INTEGER)) bad("intake/metadata-too-large", "PAX extension exceeds metadata limit", { size: size.toString(), limit: limits.maxMetadataBytes.toString() });
        accounting.addMetadataBytes(size);
        const payload = new Uint8Array(Number(size));
        for (let offset = 0; offset < payload.length;) { const part = await reader.exact(Math.min(limits.maxReadChunkBytes, payload.length - offset)); payload.set(part, offset); offset += part.length; }
        const pad = Number((512n - size % 512n) % 512n);
        if (pad) { const padding = await reader.exact(pad); accounting.addMetadataBytes(BigInt(pad)); if (padding.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "non-zero PAX padding"); }
        pax = parsePax(payload); continue;
      }
      if (type === "g" || type === "L" || type === "K" || type === "S") bad("intake/path-ambiguous", "global, GNU long-name and sparse tar extensions are unsupported");
      if (type !== "0" && type !== "5") {
        if ("123467".includes(type)) bad(type === "1" || type === "2" ? "intake/link-rejected" : "intake/special-file-rejected", "tar links and special files are rejected");
        bad("intake/path-ambiguous", "unsupported tar entry type", { type });
      }
      if (pax?.has("size")) size = paxSize(pax.get("size")!);
      const paxPath = pax?.get("path");
      let path = paxPath ?? headerPath;
      pax = undefined;
      if (path.includes("\0")) bad("intake/path-ambiguous", "tar path contains NUL");
      // POSIX directory headers commonly carry one trailing slash. Strip that
      // one marker only; validateEntryPath rejects doubled or ambiguous slashes.
      if (type === "5" && path.endsWith("/") && !path.endsWith("//")) path = path.slice(0, -1);
      const validated = validateEntryPath(limits, path);
      if (paxPath !== undefined) accounting.addMetadataBytes(BigInt(Buffer.byteLength(path, "utf8")));
      if (type === "5" && size !== 0n) bad("intake/path-ambiguous", "directory entry must have zero size", { path, size: size.toString() });
      accounting.addEntry({ path, declaredBytes: type === "5" ? 0n : size, isDirectory: type === "5" });
      if (type === "5") {
        yield { path: validated, kind: "directory", declaredBytes: 0n };
        continue;
      }
      let opened = false; activeComplete = false;
      const padding = Number((512n - size % 512n) % 512n);
      const openStream = (): BoundedByteStream => {
        if (opened) bad("intake/path-ambiguous", "tar member stream is single-use", { path });
        opened = true;
        let cancelled = false;
        const stream: BoundedByteStream = {
          async *chunks() {
            let remaining = size;
            while (remaining > 0n) {
              token?.throwIfCancelled();
              if (cancelled) return;
              const amount = Number(remaining > BigInt(limits.maxReadChunkBytes) ? BigInt(limits.maxReadChunkBytes) : remaining);
              const chunk = await reader.exact(amount);
              remaining -= BigInt(chunk.length); accounting.addActualBytes(BigInt(chunk.length)); yield chunk;
            }
            if (padding) { const bytes = await reader.exact(padding); accounting.addMetadataBytes(BigInt(padding)); if (bytes.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "non-zero tar member padding", { path }); }
            activeComplete = true;
          },
          async cancel() { cancelled = true; },
        };
        return stream;
      };
      yield { path: validated, kind: "file", declaredBytes: size, openStream };
      if (!opened) bad("intake/path-ambiguous", "tar member stream was skipped", { path });
      if (!activeComplete) bad("intake/path-ambiguous", "tar member stream was not fully consumed", { path });
    }
  } finally { await reader.close(); }
};

