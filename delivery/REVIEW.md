# Tessera Job 5 independent review

**Recommendation — address both medium findings before relying on custom depth limits or slow input filesystems.** The default intake paths passed the focused suite. The pre-freeze blockers did not recur.

## Independence and scope

I am an independent non-author. I contributed no product code, product tests, qualification fixes or freeze work. I checked the batch board before starting, fetched the existing bundle, and verified the review checkout against its tree before and after testing. My work consists of this review, `qa/review.mjs`, the separate review result and disposable scratch probes. The 70 product paths predate this review. A shared commit identity alone cannot attest individual authorship.

| Object | Verified ID |
| --- | --- |
| [Upstream parent](https://github.com/khaed1/Tessera/commit/86e7ba12c6bd4057a53b194c7a877e80388a013b) | `86e7ba12c6bd4057a53b194c7a877e80388a013b` |
| Parent tree | `87f89ed261525a1aa09eb04481d973a49747c42a` |
| Batch trunk during review | `b8e5125ef4853b1eb15c3d0793dc0caef677cab0` |
| Frozen commit, refs/heads/intake-job5 | `41a02ec5fda9b0248a7d3d2904387fc5bb0bc505` |
| Frozen tree and independent overlay tree | `1c739cfa7678280ffb2637073f88ca61cb54e3c8` |

The goal checkout lacked the upstream object. I fetched the pinned commit directly from khaed1/Tessera in scratch and checked both Git IDs. I overlaid tracked src, schemas, docs, scripts and test from trunk excluding scratch. The index matched the fetched bundle exactly. I tested detached FETCH_HEAD. The single-parent diff adds 56 paths and modifies 14 (+19,422 / −37). See `qa/freeze.json` for the itemized list checked against the patch. No dependency, lock, vendored package or pre-existing test changed.

## Open findings by severity

### Critical / blocker

None identified.

### High

None identified.

### Medium

**R1 — A configured depth above 16 can prevent settlement.** `src/intake/policy.ts:192,226` accepts a larger depth. The runner validates against that policy, but `src/intake/projection.ts:85–99,158–162` uses the defaults again and only handles overflow specially. The error reaches `src/intake/service.ts:173–175,299–323` as an internal failure. The guide acknowledges the second limit at `docs/intake.md:131–137`.

With the real child, memory store, issued run grant and one one-byte file, depth 16 under limit 16 settled with three revisions. Depth 17 under limit 16 settled with four including the rejection Finding. **Raising the limit to 17** for that same input produced `failed / internal`, no receipt and status `active` with one file. A successful inspection can thus leave no disposition. Pass the bound policy through projection and validate against it consistently, or reject unsupported depth at construction. Add these three service cases on both stores and assert the resulting dispositions.

**R2 — Grant setup can outlive cancellation and the time budget.** `src/intake/process.ts:434–468,721–741` reserves a slot before awaiting module loading and filesystem metadata. Supervision starts its clock only at line 550 and attaches cancellation at 662–665. A stalled metadata call can keep the request pending and block subsequent work even without a child.

In a scratch process I gated only the input directory's `lstat` promise, with concurrency 1 and wall budget 20 ms. After entry I aborted the first job. It was still pending 100 ms later. A second job returned `refused / concurrency-exhausted`. Opening the gate let the first return `cancelled`. This simulated delay establishes control flow, not a measured filesystem outage. Start the deadline and cancellation handling before setup, carry the remaining budget into supervision and prevent late setup from spawning. Bound outstanding metadata work separately or isolate it in a terminable helper. Test cancellation, timeout, slot recovery and late completion.

### Low

**R3 — An unusable heap cap passes service setup.** `src/intake/policy.ts:166–174,197` and `src/intake/service.ts:115–129` accept a positive heap maximum below the runner minimum. `src/intake/process.ts:324–329,408–416` then refuses each job. With heap base and maximum both 63 MiB a one-byte directory produced `running-failed / job-invalid` and active status with no progress. At 64 MiB it settled. The minimum is documented at `docs/intake.md:159`. Validate that minimum when binding the process runner, before claiming a reference. Keep custom runner requirements separate and test both sides of the boundary.

### Informational

**R4 — Patch whitespace.** `git diff --check HEAD^ HEAD` exited 2 for an extra blank line at EOF in `src/intake/tar.ts:456` and `src/persistence/postgres/intake-state.ts:138`. No runtime effect. Trim both in a subsequent authorized revision. The reviewed bytes remain frozen.

## Trace through the implementation

- **Readers and Job 1.** `src/intake/paths.ts:42–89,107–153` checks raw and NFC names, depth and prefix conflicts. `src/intake/tar.ts:232–285` and `src/intake/zip.ts:105–109,268–288` account for expansion during reads. `src/intake/input.ts:36–54,212–235,350–377` checks links, identity, size, mode and timestamps and revisits entries. `src/verify/index.ts:176` and `src/intake/inspection.ts:518,584–602` share the bounded digest logic in `src/verify/sha256.ts:101–172`. Safetensors checks length before allocation, GGUF checks lengths and tensor ranges, and pickle records opcode imports and coverage limits (`src/intake/safetensors.ts:358–375`, `gguf.ts:179–180,340–361`, `pickle.ts:264,470–477,595–601,640–648`). Static observations establish no model safety.
- **Process and scale.** `src/intake/process.ts:307–320,355–387,541–558,600–617,701–709,727–742` uses a fixed code bundle, one input read grant, explicit pipes, no inherited application environment, limited V8 heap, progress deadlines, shared slots and kill/reap cleanup. Policy lines 216–233 give 1 TiB/file, 4 TiB/package, 1 MiB chunks and four children. At 50,000 bytes/ms plus 300,000 ms, 4 TiB needs 88,260,931 ms under 36 hours, with 125,536 ms inactivity after that many proven bytes and a 2 GiB default heap ceiling. Sparse tests through 1 GiB cover memory, hashes and mutation (`test/intake-sparse.test.mjs:126–195`). Full TiB behavior is arithmetic extrapolation.
- **Jobs 2 and 3.** `src/intake/projection.ts:115–140,163–176,180–230` constructs source, intake-observed manifest, pinned process disposition and Findings without class, custody or admission. Output overflow can yield a compact rejection. The service exposes start, status, cancel and release. `src/persistence/authz.ts:114–139` requires explicit targetless grants. `src/persistence/operations.ts:218–249,298–299,371–372` reuses validated creation and reserves the new record types. Existing ledger operation names remain unchanged. The wider record and action unions may require downstream exhaustive switches to add cases.
- **Embargo.** Projection separates private Findings while manifest names, hashes and sizes remain public. Publication seals and settles in one fenced transaction (`src/intake/publication.ts:171–191`). `src/persistence/intake-state.ts:568–585` rechecks due time. PostgreSQL clears consumed payloads transactionally (`src/persistence/postgres/intake-state.ts:62–70`). `src/intake/release.ts:128–157,164–204` separately authorizes, consumes one due row, records seal time in evidence and verifies replay. Memory and PGlite privacy tests exercised discovery, CLI inspect, export, archive restore and release history (`test/intake-privacy.test.mjs:71–174`, `test/support/intake-privacy.mjs:87–134`). No public queue reader or unreleased payload observed. Database administrators and the host clock remain trusted.

## Recheck of qa/audit.md

| Earlier issue | Frozen evidence and outcome |
| --- | --- |
| B1, B2 | Resolved in the exercised paths. Publication validates UTC instants and reauthorizes inside the writer (`src/intake/publication.ts:160–190`). Clean build and publication cases at `test/intake-publication.test.mjs:40–94` including rollback and invalid clocks passed. |
| H1 | Resolved. `src/intake/session.ts:295–359` requires the current isolated file event, matching package hint, path, digest, size, scanner, policy and observations, then awaits terminal completion. Reuse saves a checkpoint write. Changed-byte and resumed tar tests passed at `test/intake-adapters.test.mjs:158–178,303–337`. |
| H2 | Resolved. `src/intake/identity.ts:205–232` checks private request identity separately from verified public receipt and pin. Replay after removal, conflict and lost response passed at `test/intake-adapters.test.mjs:124–156,234–264`. |
| H3, M1 | Resolved within one service. `src/intake/service.ts:264–275,317–323,360–369` guards by digest, clears only the owning controller and checks current actor and grant before abort. Duplicate, expiry and simultaneous cases passed at `test/intake-adapters.test.mjs:185–198,279–301,339–355`. Use distinct lease owners across workers. |
| M2 | Resolved. The identity, publication and operations suites passed with issued handles and settled replay checks, including `test/intake-operations.test.mjs:295–307`. |

## Execution record and limitations

Node 24.21.0 and npm 11.19.0 were staged in scratch. Product commands ran on the detached bundle using the pinned offline dependencies.

| Command | Exit | Evidence |
| --- | ---: | --- |
| `git fetch` upstream, `git show -s --format='%H %T'`, overlay `git write-tree` | 0 | IDs above |
| `(cd delivery && sha256sum -c SHA256SUMS)` | 0 | Bundle and patch OK |
| `git bundle verify`, `git fetch … refs/heads/intake-job5`, `git checkout --detach FETCH_HEAD`, `git diff --exit-code HEAD` | 0 | Parent present, tracked assembly unchanged |
| `npm run install:offline`, `npm run build` | 0 each | 25 packages, clean TypeScript build |
| `node --test test/intake-*.test.mjs` | 0 | 698 passed in 21 suites, zero failed, cancelled or skipped |
| `node ../probe.mjs`, `node ../delay.mjs` | 0 each | Scratch-only reproductions R1–R3. Successful probes confirm the reported failures. |
| `node --test` on all 45 parent top-level test files | Blocked | Sandbox refused loopback network access. No completed report or exit code was returned. |
| `node --test $(cat ../subset)` | 0 | 41 parent files, 1,214 tests, 1,212 passed, zero failed, two skipped because the network guard requires npm run check |
| `node --test qa/review.mjs` | 0 | Four passed at root and on a clean offline copy. Builtins check delivery hashes, packed commit, all 70 Git blob IDs and default policy accounting including one byte over both size limits. Node warns that TypeScript stripping is experimental. |

The subset was the top-level `test/*.test.mjs` list from `git ls-tree -r --name-only HEAD^` excluding inspect, pg-client-socket, pg-vendor and toolchain suites with local endpoint references. This leaves 33 of the baseline 1,247 outside the subset. I did not run strict runtime qualification, live PostgreSQL 16/17/18 or hosted CI. PGlite results cover the PostgreSQL adapter only. No missing results were fabricated.

The review sampled implementation paths and used deterministic test fixtures. Filesystem checks cannot provide an atomic snapshot. Node permissions rely on trusted inspector code, and V8 heap budgets exclude native buffers and total RSS. This review makes no general containment or model safety guarantee. No product files were changed to address the findings.
