/**
 * Intake policy: configurable limits, stable error codes and overflow-safe
 * package accounting for Job 5 (intake + validation).
 *
 * Nothing here loads, executes or extracts package content. This module only
 * decides, from declared and observed sizes, whether an intake must be
 * rejected before any archive member is read in full.
 */

const KiB = 1024n;
const MiB = KiB * 1024n;
const GiB = MiB * 1024n;
const TiB = GiB * 1024n;

/** Largest value a byte counter or limit may hold. Keeps accounting overflow-safe on 64-bit bigint math. */
export const MAX_ACCOUNTABLE_BYTES = 16n * TiB;

/** Stable, machine-readable intake rejection codes. Never renumber or reuse; add new codes instead. */
export const INTAKE_ERROR_CODES = [
  "intake/path-absolute",
  "intake/path-drive",
  "intake/path-traversal",
  "intake/path-ambiguous",
  "intake/path-invalid-utf8",
  "intake/path-too-long",
  "intake/path-collision",
  "intake/path-clash",
  "intake/too-many-entries",
  "intake/too-many-small-files",
  "intake/entry-too-large",
  "intake/package-too-large",
  "intake/metadata-too-large",
  "intake/compression-ratio",
  "intake/nesting-too-deep",
  "intake/link-rejected",
  "intake/special-file-rejected",
  "intake/header-too-large",
  "intake/limit-invalid",
  "intake/counter-overflow",
] as const;

export type IntakeErrorCode = (typeof INTAKE_ERROR_CODES)[number];

const INTAKE_ERROR_CODE_SET: ReadonlySet<string> = new Set(INTAKE_ERROR_CODES);

export function isIntakeErrorCode(value: unknown): value is IntakeErrorCode {
  return typeof value === "string" && INTAKE_ERROR_CODE_SET.has(value);
}

/** A JSON-safe description of an intake rejection. Never holds package content. */
export interface IntakeErrorInfo {
  readonly code: IntakeErrorCode;
  readonly message: string;
  readonly details?: { readonly [name: string]: string | number | boolean | null };
}

/** Thrown by policy checks, path validation and accounting. Callers convert it to a Finding/disposition. */
export class IntakeError extends Error {
  override readonly name = "IntakeError";

  constructor(
    readonly code: IntakeErrorCode,
    message: string,
    readonly details?: { readonly [name: string]: string | number | boolean | null },
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }

  toInfo(): IntakeErrorInfo {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * Size and shape limits applied before any package content is trusted.
 *
 * All byte-valued limits are bigint so that an adversarial declared size
 * (for example a GGUF/safetensors header claiming `Number.MAX_VALUE` bytes)
 * can never round, overflow or compare incorrectly against a limit.
 */
export interface IntakeLimits {
  /** Hard cap on the declared or actual size of a single package member. Default: 1 TiB. */
  readonly maxFileBytes: bigint;
  /** Hard cap on the sum of declared or actual sizes across the whole package. Default: 4 TiB. */
  readonly maxPackageBytes: bigint;
  /** Hard cap on the number of archive/directory entries (including directories and links). */
  readonly maxEntries: number;
  /** A file at or below this size counts toward `maxSmallFiles` (small-file-count bomb defense). */
  readonly smallFileBytes: bigint;
  /** Hard cap on the number of entries at or below `smallFileBytes`. */
  readonly maxSmallFiles: number;
  /** Hard cap on the total bytes of tar/zip header and extra-field metadata read. */
  readonly maxMetadataBytes: bigint;
  /** Hard cap on parsed-model-header bytes (safetensors/GGUF declared header length). */
  readonly maxParsedHeaderBytes: bigint;
  /** Hard cap on bytes scanned per pickle file opcode stream. */
  readonly maxPickleScanBytes: bigint;
  /** Hard cap on (sum of actual bytes read) / (sum of declared/compressed bytes) for a member; guards decompression bombs. */
  readonly maxCompressionRatio: number;
  /** Hard cap on directory/archive nesting depth. */
  readonly maxNestingDepth: number;
  /** Hard cap on a single path's length in UTF-8 bytes. */
  readonly maxPathBytes: number;
  /** Hard cap on bytes read per I/O chunk while streaming a member. */
  readonly maxReadChunkBytes: number;
  /** Byte-scaled wall-clock budget: `baseMs + ceil(bytes / bytesPerMs)`, capped at `maxMs`. */
  readonly time: ByteScaledBudget;
  /** Byte-scaled inactivity budget: no forward progress (bytes read, chunk scanned) for longer than this aborts the intake. */
  readonly inactivity: ByteScaledBudget;
  /** Byte-scaled heap budget for a single inspection child process, in bytes. */
  readonly heap: ByteScaledBudget;
  /** Hard cap on concurrent isolated inspection child processes for one intake. */
  readonly maxConcurrency: number;
}

/** `value = min(maxMs, baseMs + ceil(bytes / bytesPerMs))`, so budgets grow with declared bytes but never exceed `maxMs`. */
export interface ByteScaledBudget {
  readonly baseMs: number;
  readonly bytesPerMs: bigint;
  readonly maxMs: number;
}

function assertPositiveSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new IntakeError("intake/limit-invalid", `${name} must be a positive safe integer`, { name, value });
  }
}

function assertNonNegativeSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new IntakeError("intake/limit-invalid", `${name} must be a non-negative safe integer`, { name, value });
  }
}

function assertPositiveBigint(name: string, value: bigint, max: bigint = MAX_ACCOUNTABLE_BYTES): void {
  if (typeof value !== "bigint" || value < 1n || value > max) {
    throw new IntakeError("intake/limit-invalid", `${name} must be a positive bigint at most ${max}`, { name, value: value.toString() });
  }
}

function assertByteScaledBudget(name: string, budget: ByteScaledBudget): void {
  assertPositiveSafeInteger(`${name}.baseMs`, budget.baseMs);
  assertPositiveSafeInteger(`${name}.maxMs`, budget.maxMs);
  assertPositiveBigint(`${name}.bytesPerMs`, budget.bytesPerMs);
  if (budget.maxMs < budget.baseMs) {
    throw new IntakeError("intake/limit-invalid", `${name}.maxMs must be at least ${name}.baseMs`, { name });
  }
}

/** Validate a caller-supplied limits object. Throws `intake/limit-invalid` on any out-of-range or malformed field. */
export function assertValidLimits(limits: IntakeLimits): void {
  assertPositiveBigint("maxFileBytes", limits.maxFileBytes);
  assertPositiveBigint("maxPackageBytes", limits.maxPackageBytes);
  if (limits.maxPackageBytes < limits.maxFileBytes) {
    throw new IntakeError("intake/limit-invalid", "maxPackageBytes must be at least maxFileBytes", {});
  }
  assertPositiveSafeInteger("maxEntries", limits.maxEntries);
  assertPositiveBigint("smallFileBytes", limits.smallFileBytes);
  // 0 is a valid, deny-by-default value: no small file is tolerated at all.
  assertNonNegativeSafeInteger("maxSmallFiles", limits.maxSmallFiles);
  assertPositiveBigint("maxMetadataBytes", limits.maxMetadataBytes);
  assertPositiveBigint("maxParsedHeaderBytes", limits.maxParsedHeaderBytes);
  assertPositiveBigint("maxPickleScanBytes", limits.maxPickleScanBytes);
  if (!Number.isFinite(limits.maxCompressionRatio) || limits.maxCompressionRatio < 1) {
    throw new IntakeError("intake/limit-invalid", "maxCompressionRatio must be a finite number at least 1", {
      value: limits.maxCompressionRatio,
    });
  }
  assertPositiveSafeInteger("maxNestingDepth", limits.maxNestingDepth);
  assertPositiveSafeInteger("maxPathBytes", limits.maxPathBytes);
  assertPositiveSafeInteger("maxReadChunkBytes", limits.maxReadChunkBytes);
  assertByteScaledBudget("time", limits.time);
  assertByteScaledBudget("inactivity", limits.inactivity);
  assertByteScaledBudget("heap", limits.heap);
  assertPositiveSafeInteger("maxConcurrency", limits.maxConcurrency);
}

/**
 * Default limits.
 *
 * Rationale:
 * - `maxFileBytes` / `maxPackageBytes`: the brief requires defaults of at
 *   least 1 TiB per file and 4 TiB per package to admit real large-model
 *   packages; these are exactly those floors.
 * - `maxEntries` (200_000) / `maxSmallFiles` (100_000) at `smallFileBytes`
 *   (4 KiB): bounds entry-count and small-file-count bombs (e.g. millions of
 *   empty files) independent of total byte size.
 * - `maxMetadataBytes` (64 MiB): tar/zip header and extra-field metadata is
 *   fully buffered for parsing; this bounds that buffer regardless of
 *   package size.
 * - `maxParsedHeaderBytes` (64 MiB): safetensors/GGUF declare their own
 *   header length; this caps how much of that declared length is trusted
 *   and parsed, well above any legitimate header.
 * - `maxPickleScanBytes` (256 MiB): pickle opcode scanning (never
 *   unpickling) is bounded per file so a hostile pickle cannot force
 *   unbounded opcode-stream work.
 * - `maxCompressionRatio` (100): a conservative bound on legitimate model
 *   weight compressibility; guards against zip/gzip bombs.
 * - `maxNestingDepth` (16): bounds archive-in-archive and directory nesting.
 * - `maxPathBytes` (4096): matches common filesystem path limits.
 * - `maxReadChunkBytes` (1 MiB): a reasonable streaming chunk size for
 *   incremental hashing with a bounded heap.
 * - `time` (30s base, +1ms per 8 MiB, capped at 6h) and `inactivity` (60s
 *   base, +1ms per 64 MiB of total progress, capped at 15 min) scale with
 *   declared package bytes so a 4 TiB package gets proportionally more
 *   budget than a small one, while the hard `maxMs` ceiling means a lie
 *   about size cannot buy unbounded time.
 * - `heap` reuses the same shape for a byte-valued budget: 256 MiB base,
 *   +1 byte per 256 declared package bytes, capped at 2 GiB per isolated
 *   child process — enough headroom for streaming/hashing state without
 *   ever approaching the size of the package itself.
 * - `maxConcurrency` (4): bounds how many isolated child processes one
 *   intake may run at once.
 */
export const DEFAULT_INTAKE_LIMITS: IntakeLimits = Object.freeze({
  maxFileBytes: TiB,
  maxPackageBytes: 4n * TiB,
  maxEntries: 200_000,
  smallFileBytes: 4n * KiB,
  maxSmallFiles: 100_000,
  maxMetadataBytes: 64n * MiB,
  maxParsedHeaderBytes: 64n * MiB,
  maxPickleScanBytes: 256n * MiB,
  maxCompressionRatio: 100,
  maxNestingDepth: 16,
  maxPathBytes: 4096,
  maxReadChunkBytes: 1_048_576,
  time: Object.freeze({ baseMs: 30_000, bytesPerMs: 8n * MiB, maxMs: 6 * 60 * 60 * 1000 }),
  inactivity: Object.freeze({ baseMs: 60_000, bytesPerMs: 64n * MiB, maxMs: 15 * 60 * 1000 }),
  heap: Object.freeze({ baseMs: 256 * Number(MiB), bytesPerMs: 256n, maxMs: 2048 * Number(MiB) }),
  maxConcurrency: 4,
});

/**
 * Evaluate a byte-scaled budget in milliseconds for a package of `totalBytes`.
 * Overflow-safe: all arithmetic is bigint until the final, already-capped
 * result is narrowed to a safe integer number of milliseconds.
 */
export function evaluateTimeBudgetMs(budget: ByteScaledBudget, totalBytes: bigint): number {
  if (totalBytes < 0n) throw new IntakeError("intake/counter-overflow", "totalBytes must not be negative", {});
  const scaled = BigInt(budget.baseMs) + ceilDiv(totalBytes, budget.bytesPerMs);
  const capped = scaled > BigInt(budget.maxMs) ? BigInt(budget.maxMs) : scaled;
  return Number(capped);
}

/**
 * Evaluate a byte-scaled heap budget in bytes for a package of `totalBytes`.
 * `budget.baseMs` is reused as the base byte count and `budget.maxMs` as the
 * hard byte ceiling (0 means "no scaling beyond the base"), keeping the same
 * `ByteScaledBudget` shape for every scaled resource.
 */
export function evaluateHeapBudgetBytes(budget: ByteScaledBudget, totalBytes: bigint): bigint {
  if (totalBytes < 0n) throw new IntakeError("intake/counter-overflow", "totalBytes must not be negative", {});
  const base = BigInt(budget.baseMs);
  const scaled = base + ceilDiv(totalBytes, budget.bytesPerMs);
  const ceiling = budget.maxMs > 0 ? BigInt(budget.maxMs) : scaled;
  return scaled > ceiling ? ceiling : scaled;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new IntakeError("intake/limit-invalid", "bytesPerMs must be positive", {});
  return (numerator + denominator - 1n) / denominator;
}

/** Overflow-safe running totals for one package intake, checked against `IntakeLimits` as entries are observed. */
export interface PackageAccounting {
  /** Record one observed entry. Throws an `IntakeError` the instant any limit is exceeded. */
  addEntry(entry: { readonly path: string; readonly declaredBytes: bigint; readonly isDirectory?: boolean }): void;
  /** Record additional actual (post-decompression) bytes read for compression-ratio accounting. Throws on ratio or size overflow. */
  addActualBytes(actualBytes: bigint): void;
  /** Record metadata bytes consumed (tar/zip headers, extra fields). Throws `intake/metadata-too-large` past the cap. */
  addMetadataBytes(metadataBytes: bigint): void;
  readonly totalDeclaredBytes: bigint;
  readonly totalActualBytes: bigint;
  readonly totalMetadataBytes: bigint;
  readonly entryCount: number;
  readonly smallFileCount: number;
}

function addBoundedBigint(current: bigint, delta: bigint, max: bigint, code: IntakeErrorCode, message: string): bigint {
  if (delta < 0n) throw new IntakeError("intake/counter-overflow", "a byte delta must not be negative", {});
  const next = current + delta;
  if (next > max) throw new IntakeError(code, message, { total: next > MAX_ACCOUNTABLE_BYTES ? "overflow" : next.toString() });
  return next;
}

/** Create overflow-safe, limit-checked running totals for one package intake. */
export function createPackageAccounting(limits: IntakeLimits): PackageAccounting {
  assertValidLimits(limits);
  let totalDeclaredBytes = 0n;
  let totalActualBytes = 0n;
  let totalMetadataBytes = 0n;
  let entryCount = 0;
  let smallFileCount = 0;

  return {
    addEntry(entry) {
      if (entry.declaredBytes < 0n) {
        throw new IntakeError("intake/counter-overflow", "declaredBytes must not be negative", { path: entry.path });
      }
      if (entry.declaredBytes > limits.maxFileBytes) {
        throw new IntakeError("intake/entry-too-large", "entry exceeds maxFileBytes", {
          path: entry.path, declaredBytes: entry.declaredBytes.toString(), limit: limits.maxFileBytes.toString(),
        });
      }
      if (entryCount + 1 > limits.maxEntries) {
        throw new IntakeError("intake/too-many-entries", "package exceeds maxEntries", { limit: limits.maxEntries });
      }
      entryCount += 1;
      totalDeclaredBytes = addBoundedBigint(
        totalDeclaredBytes, entry.declaredBytes, limits.maxPackageBytes,
        "intake/package-too-large", "package exceeds maxPackageBytes",
      );
      if (!entry.isDirectory && entry.declaredBytes <= limits.smallFileBytes) {
        smallFileCount += 1;
        if (smallFileCount > limits.maxSmallFiles) {
          throw new IntakeError("intake/too-many-small-files", "package exceeds maxSmallFiles", { limit: limits.maxSmallFiles });
        }
      }
    },
    addActualBytes(actualBytes) {
      totalActualBytes = addBoundedBigint(
        totalActualBytes, actualBytes, MAX_ACCOUNTABLE_BYTES,
        "intake/counter-overflow", "actual bytes accounting overflowed",
      );
      const denominator = totalDeclaredBytes > 0n ? totalDeclaredBytes : 1n;
      if (totalActualBytes > denominator * BigInt(Math.ceil(limits.maxCompressionRatio))) {
        throw new IntakeError("intake/compression-ratio", "observed expansion exceeds maxCompressionRatio", {
          actualBytes: totalActualBytes.toString(), declaredBytes: totalDeclaredBytes.toString(), limit: limits.maxCompressionRatio,
        });
      }
    },
    addMetadataBytes(metadataBytes) {
      totalMetadataBytes = addBoundedBigint(
        totalMetadataBytes, metadataBytes, limits.maxMetadataBytes,
        "intake/metadata-too-large", "metadata exceeds maxMetadataBytes",
      );
    },
    get totalDeclaredBytes() { return totalDeclaredBytes; },
    get totalActualBytes() { return totalActualBytes; },
    get totalMetadataBytes() { return totalMetadataBytes; },
    get entryCount() { return entryCount; },
    get smallFileCount() { return smallFileCount; },
  };
}

/** Check a declared header length (safetensors/GGUF) against `maxParsedHeaderBytes` before any parsing. */
export function checkHeaderBytes(limits: IntakeLimits, declaredHeaderBytes: bigint): void {
  if (declaredHeaderBytes < 0n) throw new IntakeError("intake/counter-overflow", "declaredHeaderBytes must not be negative", {});
  if (declaredHeaderBytes > limits.maxParsedHeaderBytes) {
    throw new IntakeError("intake/header-too-large", "declared header exceeds maxParsedHeaderBytes", {
      declaredHeaderBytes: declaredHeaderBytes.toString(), limit: limits.maxParsedHeaderBytes.toString(),
    });
  }
}

/** Check nesting depth (directory or archive-in-archive) against `maxNestingDepth`. */
export function checkNestingDepth(limits: IntakeLimits, depth: number): void {
  if (!Number.isSafeInteger(depth) || depth < 0) {
    throw new IntakeError("intake/limit-invalid", "depth must be a non-negative safe integer", { depth });
  }
  if (depth > limits.maxNestingDepth) {
    throw new IntakeError("intake/nesting-too-deep", "nesting exceeds maxNestingDepth", { depth, limit: limits.maxNestingDepth });
  }
}
