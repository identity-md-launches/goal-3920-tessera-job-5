/**
 * Intake path validation: rejects absolute, drive-rooted, traversal,
 * ambiguous, invalid-UTF-8 and over-length paths, and detects NFC
 * normalization collisions and file/directory-prefix clashes across a
 * package's entries before any member is read.
 */

import { IntakeError, type IntakeLimits } from "./policy.js";

const DRIVE_LETTER = /^[A-Za-z]:/;
// A lone "." or ".." segment, a leading/trailing/doubled "/", a trailing
// "/." or similar are all rejected outright rather than silently resolved,
// so no two distinct raw paths can ever normalize to the same target.
const AMBIGUOUS_SEGMENT = /^\.{1,2}$/;

export interface ValidatedPath {
  /** The original, unmodified path as declared by the archive/directory entry. */
  readonly raw: string;
  /** Forward-slash-joined, NFC-normalized segments. Used for collision and clash detection. */
  readonly normalized: string;
  readonly segments: readonly string[];
  readonly depth: number;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** True if `value` round-trips through UTF-8 decoding without replacement, i.e. it was valid UTF-8 bytes. */
function isValidUtf8String(value: string): boolean {
  return !value.includes("\uFFFD");
}

/**
 * Validate and normalize one declared path. Throws an `IntakeError` with a
 * stable `intake/path-*` code on the first problem found. Never consults the
 * filesystem: this is a pure check of the declared string.
 */
export function validateEntryPath(limits: IntakeLimits, raw: string): ValidatedPath {
  if (raw.length === 0) {
    throw new IntakeError("intake/path-ambiguous", "path must not be empty", { path: raw });
  }
  if (!isValidUtf8String(raw)) {
    throw new IntakeError("intake/path-invalid-utf8", "path is not valid UTF-8", { path: raw });
  }
  if (utf8ByteLength(raw) > limits.maxPathBytes) {
    throw new IntakeError("intake/path-too-long", "path exceeds maxPathBytes", {
      path: raw, bytes: utf8ByteLength(raw), limit: limits.maxPathBytes,
    });
  }
  const slashed = raw.replaceAll("\\", "/");
  if (slashed.startsWith("/") || slashed.startsWith("//")) {
    throw new IntakeError("intake/path-absolute", "path must not be absolute", { path: raw });
  }
  if (DRIVE_LETTER.test(slashed)) {
    throw new IntakeError("intake/path-drive", "path must not name a drive", { path: raw });
  }
  const rawSegments = slashed.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) {
    throw new IntakeError("intake/path-ambiguous", "path must not contain empty segments", { path: raw });
  }
  for (const segment of rawSegments) {
    if (AMBIGUOUS_SEGMENT.test(segment)) {
      const code = segment === ".." ? "intake/path-traversal" : "intake/path-ambiguous";
      throw new IntakeError(code, "path must not contain '.' or '..' segments", { path: raw, segment });
    }
    if (!isValidUtf8String(segment)) {
      throw new IntakeError("intake/path-invalid-utf8", "path segment is not valid UTF-8", { path: raw, segment });
    }
  }
  const normalizedSegments = rawSegments.map((segment) => segment.normalize("NFC"));
  const depth = normalizedSegments.length;
  if (depth > limits.maxNestingDepth) {
    throw new IntakeError("intake/nesting-too-deep", "path exceeds maxNestingDepth", { path: raw, depth, limit: limits.maxNestingDepth });
  }
  return { raw, normalized: normalizedSegments.join("/"), segments: normalizedSegments, depth };
}

/**
 * Tracks every validated path in a package and rejects, before any content
 * is read, a second entry whose NFC-normalized path collides with one
 * already seen, or an entry that would make one path both a file and a
 * directory prefix of another (a "file/prefix clash").
 */
export class PathRegistry {
  #seenPaths = new Set<string>();
  #seenPrefixes = new Set<string>();

  /** Register `entry`. Throws `intake/path-collision` or `intake/path-clash` if this entry conflicts with one already registered. */
  register(entry: ValidatedPath): void {
    const key = entry.normalized;
    if (this.#seenPaths.has(key)) {
      throw new IntakeError("intake/path-collision", "two distinct paths normalize to the same NFC form", { path: entry.raw, normalized: key });
    }
    if (this.#seenPrefixes.has(key)) {
      throw new IntakeError("intake/path-clash", "path is used as both a file and a directory prefix", { path: entry.raw, normalized: key });
    }
    let prefix = "";
    for (let index = 0; index < entry.segments.length - 1; index += 1) {
      prefix = prefix.length === 0 ? entry.segments[index]! : `${prefix}/${entry.segments[index]}`;
      if (this.#seenPaths.has(prefix)) {
        throw new IntakeError("intake/path-clash", "path is used as both a file and a directory prefix", { path: entry.raw, normalized: prefix });
      }
      this.#seenPrefixes.add(prefix);
    }
    this.#seenPaths.add(key);
  }

  get size(): number {
    return this.#seenPaths.size;
  }
}
