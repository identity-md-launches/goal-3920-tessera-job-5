# Tessera Job 5 · Intake and validation

The frozen assembly passed the strict offline suite and three live PostgreSQL runs. **Two medium findings remain open.** Keep depth at most 16 and avoid filesystems where input metadata calls may stall. Use a heap budget of at least 64 MiB. A completed intake records observations and never admits a model.

## Release identity

| Object | Git ID |
| --- | --- |
| [Upstream parent](https://github.com/khaed1/Tessera) | `86e7ba12c6bd4057a53b194c7a877e80388a013b` |
| Parent tree | `87f89ed261525a1aa09eb04481d973a49747c42a` |
| Qualification trunk | `2bdf92c14f1ea5b71d074705b1a83e8d34fc4c22` |
| Qualification tree | `cdeb7f3a268fc1764681ab19f10f1ffdbedd590a` |
| Freeze overlay | `425f1cf906042a82c301a73211f6321dd4a55005` |
| Single child commit at `refs/heads/intake-job5` | `41a02ec5fda9b0248a7d3d2904387fc5bb0bc505` |
| Frozen tree | `1c739cfa7678280ffb2637073f88ca61cb54e3c8` |
| PG16 overlay | `e13c610bd9dd0350608f34bfbd623b0c9d509497` |
| Review and PG18 overlay | `b8e5125ef4853b1eb15c3d0793dc0caef677cab0` |
| Report overlay | `47ec71199f883d298511c355f3fbfc80565bc10f` |

| File | SHA-256 verified against [SHA256SUMS](SHA256SUMS) |
| --- | --- |
| [Tessera.bundle](Tessera.bundle) | `4ae9677c276903bd35ef4cb8a62ec81cdfc33ac205373e8cb3bf374ea3a0da69` |
| [Tessera.patch](Tessera.patch) | `8200f3607a171032c9305d5d5668ab8b34ccaa52d6db33492331be78562a2384` |

The goal checkout lacked the upstream object. Both the GitHub codeload marker plus pristine `git write-tree` and a direct upstream Git fetch confirmed the parent IDs. Overlaying tracked src, schemas, docs, scripts and test excluding scratch produced the frozen tree. Checksum verification, bundle verification, detached fetch/checkout, tracked comparison and a separate parent index with `git apply --cached --check` then `git apply --cached` all exited 0. The patched index produced the same tree. Removing only docs/intake.md from that index reproduced the qualification tree. All 69 earlier file digests match.

[Freeze](../qa/freeze.json), [strict](../qa/strict.json), [PG16](../qa/pg16.json), [PG17](../qa/pg17.json), [PG18](../qa/pg18.json) and [independent review](REVIEW.md) identify the same parent, commit and trees. PG17 reports indexing the bundle pack with the prerequisite available. PG18 records checksum verification without a separate bundle digest field. The different batch trunk IDs track accompanying evidence. QA, report and review are outside the product commit.

## Applying offline

Use a clean local Tessera clone containing the parent commit **and its objects**. The incremental bundle cannot bootstrap an empty repository. Make the delivery directory available outside the clone and set D to its absolute path. Run from the clone root with Git, Linux, Node 24.21.0 and npm 11.19.0 already available.

```sh
set -eu
(cd "$D" && sha256sum -c SHA256SUMS)
base=86e7ba12c6bd4057a53b194c7a877e80388a013b
test "$(git rev-parse "$base^{tree}")" = 87f89ed261525a1aa09eb04481d973a49747c42a
git bundle verify "$D/Tessera.bundle"
git fetch "$D/Tessera.bundle" refs/heads/intake-job5
git checkout --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = 41a02ec5fda9b0248a7d3d2904387fc5bb0bc505
test "$(git show -s --format=%P HEAD)" = "$base"
test "$(git rev-parse HEAD^{tree})" = 1c739cfa7678280ffb2637073f88ca61cb54e3c8
npm run install:offline
npm run build
TESSERA_STRICT_RUNTIME=1 npm run check
```

For patch-only application in a separate clean clone after checking sums, detach at the parent, run `git apply --index --check "$D/Tessera.patch"` then `git apply --index "$D/Tessera.patch"`. Compare `git write-tree` to the frozen tree before the npm steps. This stages the content. Freeze also reproduced the commit via `git am --committer-date-is-author-date` with matching committer identity (exit 0). Use the bundle for exact history. Preserve whitespace for verification.

## Interfaces and boundaries

- [Operator guide](../docs/intake.md) and `src/intake/index.ts` expose `createIntakeService`, `DEFAULT_INTAKE_LIMITS` and `intakePolicyDigest`. Use issued, targetless `intake.run` grants for asynchronous start, status and local cancel(operationRef, actor, capability). Default denial includes copied handles. Each worker needs a distinct owner. Leases renew every 20 s for 60 s. Status reports per-file bytes and state. A fenced writer commits outside the inspection phase using Job 3 memory or durable PostgreSQL operations.
- A settled identical request replays its verified receipt even after input changes. Use a new reference to rescan. A conflicting request can fail. Resume still scans the entire package. A matching claim, package/member, fresh hash, size, scanner version, policy and observations can save a checkpoint write. Checkpoints over 65536 canonical bytes are skipped.
- Directory, tar including gzip and stored/deflated ZIP readers stream without extraction. They reject traversal, links, special files, ambiguous NFC names and excessive expansion. Unsupported archive extensions, encryption and nested containers limit coverage. Job 1 hashes complete members incrementally. Safetensors checks declared JSON length, GGUF v2/v3 checks counted fields and ranges, and pickle through protocol 5 reports statically resolvable imports without execution. Dynamic references, disguised formats and ZIP-based weights can escape full analysis.
- The runner port uses a short-lived Node child with profile `process`, fixed code over pipes, no inherited application environment, input-only read permission and no write or subprocess grant. Exit and reap grace are 5 and 10 s. Node 24 permissions alone allow sockets. Restricted builtins and trusted scanner code matter. Native compromise is outside this boundary. Metadata rechecks detect changes without guaranteeing a snapshot. Use immutable inputs and trusted ancestors.
- Job 2 disposition pins the `intake-observed` manifest, scanner and policy. Outcomes include accepted-for-review, needs-information and rejected-at-intake. No execution, archive class, custody, weight storage or admission follows. A runner or write failure can prevent settlement. Record and action unions gain cases, so exhaustive consumers may need updates.
- Embargoed Findings stay private without a read API. Discovery, inspect, export and public archives omit them. Paths, sizes and hashes remain public. Public restores cannot recover pending releases. A separate `intake.release` grant publishes one oldest due Finding per fresh successful release at or after its date. History carries `urn:tessera:intake-sealed-at:` evidence. Trust the clock and database operators. Private storage provides no encryption guarantee.

No dependency added. Node builtins supply filesystem, zlib and process support. Existing hashing, canonical validation, persistence, vendor files, locks and the offline guard remain in use.

## Default policy and rationale

Configure complete limits on service construction. Upper bounds are inclusive. Independent checks can reject the same input earlier.

| Default | Reason |
| --- | --- |
| 1 TiB/file, 4 TiB/package, policy ceiling 16 TiB each | Accommodates four maximum shards with finite byte accounting |
| 10000 entries including directories, 5000 files of at most 4096 bytes | Bounds traversal, progress rows and tiny-file open costs |
| 64 MiB metadata, 64 MiB parsed header, 256 MiB pickle scan | Separates bookkeeping, tensor indexes and opcode work from payload hashing |
| 100× expansion, 16 segments, 4096 UTF-8 bytes before and after NFC | Limits inflation against consumed bytes, deep walks and oversized keys |
| 1 MiB reads, four children per parent (hard limits 16 MiB and 16 children) | Amortizes reads while bounding buffers and parallel pressure |
| 160 Findings/file, 48 KiB/file event, 64 MiB retained, 1 MiB wire frames | Caps observation and communication costs |
| 64 MiB and 250 ms progress intervals, 1 s write throttle, 4000000 events | Limits status traffic during long scans |
| 10000000 canonical work units | Bounds record validation separately |

Add the rounded-up byte increment to each base and clamp at the ceiling. Wall time allows 300000 ms startup plus 1 ms per 50000 bytes (50 MB/s), capped at 36 h. Stall time starts at 60000 ms and grows by 1 ms per 64 MiB proven, capped at 15 min (process maximum 1 h). Heap starts at 256 MiB plus one byte per 256 bytes planned, capped at 2 GiB (process maximum 4 GiB). This reserves parsing headroom while bounding V8 growth. Native memory is additional. Unknown size uses the package cap, compressed plans allow for expansion, wall time can grow with progress and launch heap stays fixed.

| Bytes | Wall ms | Stall ms at completion | Heap bytes |
| ---: | ---: | ---: | ---: |
| 1099511627776 | 22290233 | 76384 | 2147483648 |
| 4398046511104 | 88260931 | 125536 | 2147483648 |

Both wall estimates fit 129600000 ms. Slow media may exceed them. Job 3 separately limits operations to 256 records, 256 KiB per record including the manifest, 1 MiB per request and depth 64. Even smaller packages may trigger compact rejection with an empty partial manifest and an omission Finding.

## Test evidence

All final rows below use Node 24.21.0 and npm 11.19.0. This report run repeated `npm run install:offline` (25 packages), `npm run build` and `node --test test/intake-*.test.mjs` on detached bundle HEAD. Each exited 0. The last passed 698/698 in 21 suites with zero failures, cancellations, skips or todos, matching freeze and review. Coverage includes hostile archives, paths, tensor lengths, malicious pickle, replay, conflict, privacy, expiry, adapter rollback and mutation. Strict and live figures below come from the linked evidence, without another full or database run here.

### Strict offline

| Scope | Command | Files | Suites | Tests | Pass | Fail | Skip | Exit |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Parent | `TESSERA_STRICT_RUNTIME=1 npm run check` | 45 | 13 | 1247 | 1247 | 0 | 0 | 0 |
| Intake | `TESSERA_STRICT_RUNTIME=1 npm run check -- test/intake-*.test.mjs` | 25 | 21 | 698 | 698 | 0 | 0 | 0 |
| Frozen | `TESSERA_STRICT_RUNTIME=1 npm run check` | 70 | 34 | 1945 | 1945 | 0 | 0 | 0 |

Zero cancelled or todo. The guard ran offline install, typecheck, clean build and tests without a live URL. Conditional SQL cases outside discovery contribute no skips. The 57 upstream test and handoff files were unchanged. The combined parent and intake label digest equals the full run including duplicate and nested names. Raw TAP logs are absent, so label equality relies on the recorded hashes.

- The first frozen strict run exited 1 with 1944/1945 passed, one failed and zero skipped. Unix socket listen returned EPERM at `test/pg-client-socket.test.mjs:78:1` via 79:16, 68:9 and 70:12. Standalone retries exited 1 for EPERM then 1 for mkdtemp ENOENT at 27:15. Unix IPC permission and a short absolute scratch alias yielded 1/1 exit 0 then the full green run.
- [Qualification](../qa/qualify.json) preceded freeze. Its initial strict tree `30c68e11895e636a541df94a92e455be1fd6d2c7` had the same socket denial (1942/1943, one failure, zero skips, exit 1). The socket retry passed 1/1. Qualification finished 1945/1945 exit 0, zero skipped. Earlier focused tests passed 90/92 with two missing-action skips, exit 0. Later cases used an unknown action against the actual registry and the expanded focus passed 102/102 exit 0. Qualification flags stale uncredentialed cancellation expectations in qa/service.mjs lines 223 and 248 outside the product check.
- Review's separate parent attempt was blocked by loopback restrictions with no exit recorded. Its subset passed 1212/1214 with two guard-dependent skips, exit 0. The strict parent run above covers all 1247.

### Live SQL

Each worker ran `npm run install:offline` (exit 0) and queried `SHOW server_version` on a fresh UTF8 SCRAM cluster with loopback TCP only. To repeat, supply a disposable local database URL to the launcher only, using `TESSERA_PG_URL="$DB_URL" npm run test:postgres` with a writable scratch TMPDIR. Never point it at production.

| Server | Command | Live | PGlite | Memory | Independent | Tests | Pass | Fail | Skip | Exit |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 16.16 | `npm run test:postgres` | 87 | 26 | 25 | 1 | 139 | 139 | 0 | 0 | 0 |
| 17.12 | `npm run test:postgres` | 87 | 26 | 25 | 1 | 139 | 139 | 0 | 0 | 0 |
| 18.7 | `npm run test:postgres` | 87 | 26 | 25 | 1 | 139 | 139 | 0 | 0 | 0 |

Zero cancelled or todo. Live totals include 66 existing cases and 21 intake cases (10 private, service parent plus nine children, one privacy). Each cluster returned the same schema names before and after and stopped with exit 0. This comparison cannot attest object contents. Evidence covers one successful local run per version.

- PG16 first ran projection and records before build (exit 1, missing dist/contracts/canonical/index.js at both test files line 1). Its initial launcher passed 104/112, failed eight, skipped zero, exit 1. Temporary directory ENOENT affected test/intake-adapters.test.mjs lines 273, 274, 276 and 303, test/intake-privacy.test.mjs lines 170, 174 and 179, and test/intake-private.test.mjs line 417. A fresh cluster with scratch TMPDIR resolved it. PG16 and PG17 each passed `node --test test/intake-projection.test.mjs test/intake-records.test.mjs` 24/24 after build, zero skips, exit 0.
- PG18 initdb interpreted the dash password argument as a filename. Setup succeeded with a private temporary file. The first setup exit is unrecorded. `node --test --test-concurrency=1 test/intake-publication.test.mjs test/intake-release.test.mjs` passed 42/42, zero skips, exit 0.

### Sparse process measurements

Frozen strict samples with a fixed 64 MiB heap budget (40 MiB old space and 8 MiB semi-space flags). All sizes and peaks below are bytes. Each sparse input allocated 8192 bytes and matched an independent streaming SHA-256.

| Logical bytes | Paced ms | Child heap used peak | External peak | Child RSS peak | Parent RSS growth |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 67108864 | 801 | 7572448 | 25601286 | 79212544 | 2883584 |
| 268435456 | 2416 | 7018248 | 25601286 | 79605760 | 0 |
| 1073741824 | 8548 | 7139232 | 25601286 | 79417344 | 0 |

Heap spread was 554200 bytes across 16× logical growth, below the 4194304-byte threshold. Qualification separately measured 7503280, 6898104 and 7462112 bytes of used heap at those sizes. Strict status exposed eight distinct progress values through 1 GiB across 318 polls. Overwrite, replacement and truncation after 64 MiB of a 256 MiB input each produced `intake/input-changed`. All six publications succeeded. Chunk, event and timer samples can miss peaks. No TiB-scale throughput, concurrent capacity or OS high-water measurement is available.

## Independent review and disposition

[REVIEW.md](REVIEW.md) records non-author review and scratch reproductions. Independence is self-reported. No critical, blocker or high finding remains in that review. The earlier [audit](../qa/audit.md) blockers B1/B2 (UTC publication and type/build errors), high H1/H2/H3 (checkpoint trust, replay identity, concurrent ownership) and medium M1/M2 (cancel authorization and grant/replay tests) were addressed before freeze and rechecked in exercised paths. Current grants, private claim comparison, pinned receipts, fresh child observations and fenced settlement are central to those fixes.

| Severity | Open in frozen commit | Consequence and next fix |
| --- | --- | --- |
| Medium | R1 · src/intake/projection.ts lines 85–99 and 158–162 | Raising depth to 17 lets inspection succeed but projection reapplies 16, leaving active status without a receipt. Carry the bound policy through projection or reject unsupported settings. |
| Medium | R2 · src/intake/process.ts lines 434–468 and 721–741 | Delayed metadata setup held the only slot after abort beyond a 20 ms budget in a simulated stall. Start cancellation and deadlines before setup and bound outstanding work. |
| Low | R3 · src/intake/policy.ts and src/intake/service.ts | A 63 MiB heap binds then fails at launch, leaving active status. Enforce the process minimum at binding. The 64 MiB probe settled. |
| Informational | R4 · src/intake/tar.ts:456 and src/persistence/postgres/intake-state.ts:138 | Extra blank lines at EOF. Freeze whitespace check and review diff check exited 2. Trim in a later revision. |

These four findings remain unchanged. No fixes or results were fabricated.

## Changed paths

The product diff adds 56 files and modifies 14 (+19422 / −37). A denotes added and M modified. The separate report target adds delivery/REPORT.md and qa/report.mjs. Run `node --test qa/report.mjs` from the goal checkout to check offline evidence consistency. All eight checks passed, exit 0, zero skipped. The initial QA run failed one check because unchanged upstream PostgreSQL suites are absent from the goal overlay. The offline check now verifies the launcher and three intake suites. All seven PG16 suite hashes were also checked against the detached assembly.

```text
M docs/contracts/records.md
A docs/intake.md
A schemas/finding-record.v1.schema.json
A schemas/intake-disposition-record.v1.schema.json
M scripts/test-postgres.mjs
M src/contracts/canonical/index.ts
A src/contracts/canonical/intake.ts
M src/contracts/canonical/record-set.ts
M src/contracts/canonical/records.ts
A src/intake/child.ts
A src/intake/gguf.ts
A src/intake/identity.ts
A src/intake/index.ts
A src/intake/input.ts
A src/intake/inspection.ts
A src/intake/paths.ts
A src/intake/pickle.ts
A src/intake/policy.ts
A src/intake/ports.ts
A src/intake/process-protocol.ts
A src/intake/process.ts
A src/intake/projection.ts
A src/intake/publication.ts
A src/intake/release.ts
A src/intake/safetensors.ts
A src/intake/service.ts
A src/intake/session.ts
A src/intake/tar.ts
A src/intake/zip.ts
M src/persistence/authz.ts
M src/persistence/contracts.ts
A src/persistence/intake-state.ts
M src/persistence/memory-store.ts
M src/persistence/operations.ts
M src/persistence/postgres/index.ts
A src/persistence/postgres/intake-state.ts
M src/persistence/postgres/migrations.ts
M src/persistence/references.ts
M src/persistence/validation.ts
M src/verify/index.ts
A src/verify/sha256.ts
A test/intake-adapters.test.mjs
A test/intake-child.test.mjs
A test/intake-gguf.test.mjs
A test/intake-hash.test.mjs
A test/intake-hostile.test.mjs
A test/intake-identity.test.mjs
A test/intake-input.test.mjs
A test/intake-inspection.test.mjs
A test/intake-leases.test.mjs
A test/intake-limits.test.mjs
A test/intake-operations.test.mjs
A test/intake-pickle.test.mjs
A test/intake-policy.test.mjs
A test/intake-privacy.test.mjs
A test/intake-private.test.mjs
A test/intake-process.test.mjs
A test/intake-projection.test.mjs
A test/intake-publication.test.mjs
A test/intake-records.test.mjs
A test/intake-release.test.mjs
A test/intake-safetensors.test.mjs
A test/intake-session.test.mjs
A test/intake-sparse.test.mjs
A test/intake-tar.test.mjs
A test/intake-zip.test.mjs
A test/support/intake-adapters.mjs
A test/support/intake-hostile.mjs
A test/support/intake-privacy.mjs
A test/support/intake-sparse.mjs
```
