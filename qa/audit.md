# Tessera Job 5 pre-freeze audit

**Hold freeze for qualification.** The product build failed. An authorized inspection reached publication but left no disposition. The standalone audit check passes independently of these failures.

I reviewed the integrated code as a non-author of the product. I wrote this report, the audit tests and local test scaffolding only. I made no product, dependency, lock or public API changes. This is a review of the following snapshot, before the separate freeze and bundle verification stages.

| Item | Evidence |
| --- | --- |
| Upstream | [khaed1/Tessera](https://github.com/khaed1/Tessera/commit/86e7ba12c6bd4057a53b194c7a877e80388a013b) |
| Verified base | Codeload tar commit marker `86e7ba12c6bd4057a53b194c7a877e80388a013b` and reconstructed Git tree `87f89ed261525a1aa09eb04481d973a49747c42a` |
| intake-final trunk | Board and checkout `2a882962793aa0a6bec526150b83285ea2594e39`, tree `8c9db7dacc005ba56edfc346d13ddf832703fcc5` |
| Reviewed assembly | Scratch index tree `7528b500b840891b078433d3a301eac68d969f6b`, 61 changed paths against base. Trunk src, schemas, docs, scripts and tracked test files overlaid on base, excluding scratch. |
| Delivered source | `qa/audit.md`, `qa/audit.mjs`. Separate batch output at `artifacts/goal/batches/intake-final/items/audit/result.json`. |

## Findings for qualification

### Blocker B1 — Publication rejects valid authorization

`src/intake/publication.ts:55–57,152–153,163–177,189–190` assigns a boolean date predicate to the time used for authorization, lease checks, sealing and commit. `src/persistence/authz.ts:150–151` rejects that value. A memory service run with a one-byte directory, real child, fixed UTC clock and original issued run grant logged two allowed string-time decisions followed by a denied boolean-time decision. The result was `denied`, zero revisions and an unsettled claim. This blocks both ordinary and embargoed publication.

Return the validated timestamp or throw, retaining a separate predicate for row validation. Exercise successful service start with and without embargo, invalid and backwards clocks, stale fence, rollback and lost commit response. Verify receipt, settlement, cleanup and exactly one public disposition.

### Blocker B2 — Ten TypeScript errors

The seven publication diagnostics include the time errors above and a separate payload mismatch. Service typing also prevents a clean build.

| Path | Lines and compiler codes | Required check |
| --- | --- | --- |
| `src/intake/publication.ts` | 153, 164, 190 TS2345 and 169, 173, 177 TS2322 | Pass validated UTC strings through all clock paths. |
| `src/intake/publication.ts` | 172 TS2322 | Convert the validated FindingRecord to a checked JSON value and round-trip the sealed payload. |
| `src/intake/service.ts` | 116 TS2345 | Handle the stream's string or Buffer contract explicitly if this stream remains. |
| `src/intake/service.ts` | 250 TS2322, 251 TS7006 | Implement the generic transaction callback preserving its result type. Remove the cast hiding the callback contract. |

Require clean typecheck and build before rerunning integration tests. Emitted JavaScript below was diagnostic only.

### High H1 — Checkpoint freshness is detached from the package

`src/intake/service.ts:111–123,176–187,282–294` accepts a reuse object and opens its absolute path in the parent. `src/intake/session.ts:221–234,321–333,354–364` checks size, hash, path, scanner and policy against a member checkpoint, but never binds the fresh read to the requested input. A hit returns one file as the entire observed package with profile `process`. File inputs are archives (`src/intake/input.ts:202–235`). A member checkpoint cannot establish completeness or stability of the archive. The parent stream also lacks the child's link, mutation, concurrency and deadline checks. This is a code-path finding. The passing session test at `test/intake-session.test.mjs:190` injects a hash function and treats a single model file as the input.

Keep opening, enumerating and hashing inside the restricted child. Bind reuse to the canonical member of the current input and finish every package check before accepting observations. Regress with a two-member archive interrupted after member one, a changed second member, unrelated reuse path, stale policy or scanner, changed bytes and mid-read replacement. Require full membership or rejection and no parent content read.

### High H2 — A valid retry conflicts with its receipt

`src/intake/service.ts:264–275,300–305` passes the private intake digest to `src/intake/identity.ts:209–215`, which compares it with the ledger request digest. `src/persistence/operations.ts:245–247` computes that ledger digest from the public create request. In a separate memory transaction I used the real projection, claim, applyIntakeCreate and settleIntake helpers to seed a committed operation with its receipt pin. The digests differed and repeating the same service request returned `conflict / operation-ref-reused`. This isolates replay from B1.

Compare the canonical intake digest with the private claim. Verify the public receipt against its ledger entry and the claim's receipt pin after reauthorization, as in `src/intake/publication.ts:126–137`. Test identical start twice on each adapter, lost reply, changed input, changed identity and revoked grant. Only an authorized identical retry should return the original receipt without another scan.

### High H3 — Duplicate starts share one fence and lose cancellation

`src/intake/service.ts:247–248,277–297,360–365` sets a controller per reference without excluding an existing call. The same service reuses one owner. `src/persistence/intake-state.ts:788–802` deliberately resumes that owner's live fence. With a paused first runner and a failing second start for the same request, two runner calls occurred. After the second returned, cancel reported `not-running` while the first remained paused. The second session can also relinquish the shared lease (`src/intake/session.ts:306–317`).

Serialize local starts by reference through publication, preserving identity and digest checks. Clear only the owning controller. Test simultaneous identical and conflicting starts, cancellation and a failing duplicate. Require one live inspector and one settlement.

### Medium M1 — Cancellation has no capability check

`src/intake/service.ts:360–369` exposes cancel by operation reference alone. Any holder of the service object can distinguish and abort local active requests. Impact depends on whether the host treats that method as privileged. Restrict it to a trusted controller or require current authorization bound to the claim. Test a different actor, expired grant and unknown reference without changing the original run.

### Medium M2 — Integration tests use invalid handles and repeat a settled write

* `test/intake-identity.test.mjs:87,94` failed at 88 and 107 with denied. `test/intake-publication.test.mjs:40,59,70,81` failed at 44, 62, 74 and 86 with denied instead of succeeded, succeeded, conflict and failed respectively. Both suites pass a separate id object instead of the issued grant (`test/intake-identity.test.mjs:84–85`, `test/intake-publication.test.mjs:12–14`). Use the original grant for positive tests and retain a negative copy case. The real authorizer checks object identity at `src/persistence/authz.ts:114–120`. B1 remains independently reproducible.
* `test/intake-operations.test.mjs:105,295–307` failed on memory and PGlite with “The claim is settled”. Line 300 attempts another seal after replay. The guard at `src/persistence/intake-state.ts:543` correctly refuses settled writes. Branch on settled replay, verify the existing receipt and assert exactly one seal, retaining the stale-write rejection.

## Other reviewed paths and evidence

* **Input and mutation.** `src/intake/policy.ts:216–233,294–338` charges declared, actual, small-file and metadata limits. `paths.ts:42–90,107–153` validates before and after NFC and checks prefix clashes. In `src/intake/`, tar.ts:232–285 and zip.ts:105–109,268–288 check expansion as bytes are consumed. input.ts:36–105,257–271,339–377 checks device, inode, timestamps, size and links around reads and revisits entries. Real child tests at `test/intake-child.test.mjs:160–281` passed archive parity, hostile inputs and concurrent mutation including late archive change. These checks do not provide an atomic filesystem snapshot.
* **Scanning.** `src/intake/inspection.ts:518–644` hashes chunks and verifies final size. Safetensors length is bounded before allocation at `src/intake/safetensors.ts:358–365`. GGUF checks header and tensor ranges at `src/intake/gguf.ts:179–180,357`. Pickle import observations and opcode limits are at `src/intake/pickle.ts:470–477,595–601,640–648`. Static observations cannot establish safety. Embedded pickle in a ZIP-based checkpoint is flagged as unscanned at `src/intake/inspection.ts:622`.
* **Isolation.** `src/intake/process.ts:126–147,163–217,307–320,434–469,552–558,693–709` checks permission scope, limits builtins, pins the input, spawns with explicit pipes and cleared environment, and kills and reaps on cleanup. A scratch child launched with inspectionChildArguments could read a fixture, received access denied for a sibling fixture and a write, and lacked child, worker, addon, WASI and inspector grants. The actual child suite also passed cancellation, timeout, malformed frame and crash tests. This is a process permission profile, with no claim of OS-level containment.
* **Persistence and embargo.** `src/intake/projection.ts:120–140,205–208` separates sealed Findings from the public source, intake-observed manifest and process disposition. `src/intake/publication.ts:162–182` intends one fenced transaction. Settlement clears private file rows at `src/persistence/intake-state.ts:389`. The due-time guard at 564–580 and PostgreSQL selection and payload clearing at `src/persistence/postgres/intake-state.ts:61–70` run inside a writer transaction. `src/intake/release.ts:130–156,165–197` reauthorizes, consumes one due row, records seal time in history and pins the receipt. Memory and PGlite tests passed early, exact-date, rollback, replay, discovery and archive checks with seeded seals. `src/cli/inspect.ts:108,127` reads discovery. CLI visibility was traced only. B1 prevents an end-to-end seal from start on this revision.

## Reproduction and limits

Read the intake-final board before review and rechecked the same trunk. The goal checkout lacked the upstream Git object, so direct Git lookup failed. Downloaded the pinned codeload tar, checked `git get-tar-commit-id` and `git write-tree` before overlay. Used `git archive HEAD src schemas docs scripts test` from the goal checkout. Installed Node 24.21.0 and npm 11.19.0 in scratch only. Project installation used the base lock and vendored packages offline.

| Command in scratch assembly unless indicated | Exit | Result |
| --- | ---: | --- |
| `npm run install:offline` | 0 | 25 packages |
| `npm run build` | 1 | 10 diagnostics, B2 |
| `node_modules/.bin/tsc -p tsconfig.json --noEmitOnError false` | 2 | Same diagnostics, emitted JS for focused tests |
| `node --test test/intake-{child,input,tar,zip,policy,inspection,session,leases,private,operations,publication,release,identity,projection,records,limits}.test.mjs` | 1 | 360 tests, 350 passed, 8 failed as listed in M2, 2 conditional missing-action checks skipped because both actions are registered |
| `node --test test/intake-{gguf,hash,pickle,safetensors}.test.mjs` | 0 | 257 passed, including sparse scanner checks |
| `node smoke.mjs` (scratch-only diagnostic harness) | 0 | Recorded B1, H2 and H3 and asserted child permissions. Initial scaffold used an unissued handle and stalled before the runner. Corrected to the actual grant before measuring. |
| `node --test qa/audit.mjs` (root and pinned overlay) | 0 | 5 passed on each. Builtins only, in-memory TypeScript transformation. |

Focused product total **617 tests, 607 passed, 8 failed, 2 skipped**. The audit checks cover independent invariants and do not certify publication. No live PostgreSQL 16/17/18, full legacy suite, strict check, hosted CI, freeze, SHA256SUMS or bundle verification claimed. These belong to later targets. No results were fabricated. Qualification should resolve B1–B2 and H1–H3, address M1–M2 and repeat the focused tests before freezing.
