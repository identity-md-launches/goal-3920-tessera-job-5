import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const report = JSON.parse(read('qa/strict.json'))
const freeze = JSON.parse(read('qa/freeze.json'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('strict evidence identifies the shipped bundle and its exact overlay', () => {
  for (const key of ['parent', 'parentTree', 'commit', 'tree', 'digests']) {
    assert.deepEqual(report[key], freeze[key], key)
  }
  assert.equal(report.assemblyTree, report.tree)
  for (const [file, digest] of Object.entries(report.digests)) {
    assert.equal(sha256(read('delivery/' + file)), digest)
  }
  assert.equal(read('delivery/SHA256SUMS').toString(),
    Object.entries(report.digests).map(([file, digest]) => digest + '  ' + file + '\n').join(''))
  assert.deepEqual(report.runtime, { node: '24.21.0', npm: '11.19.0' })
})

test('the patch only adds tests and the focused run covers exactly those suites', () => {
  const patch = read('delivery/Tessera.patch').toString()
  const added = []
  for (const [, path, header] of patch.matchAll(/^diff --git a\/(\S+) b\/\1\n(.*)$/gm)) {
    assert.doesNotMatch(path, /^(package(-lock)?\.json$|vendor\/|scripts\/check\.mjs$)/)
    if (!/^(test|handoff)\//.test(path)) continue
    assert.match(header, /^new file mode /, path)
    const bytes = read(path)
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    assert.ok(patch.includes('..' + blob + '\n--- /dev/null\n+++ b/' + path + '\n'), path)
    if (/^[^/]+\/[^/]+\.test\.mjs$/.test(path)) added.push(path)
  }
  assert.ok(added.includes('test/intake-sparse.test.mjs'))
  assert.deepEqual(report.focus.files, added.sort())
  const all = [...report.base.files, ...added].sort()
  assert.equal(new Set(all).size, all.length)
  assert.deepEqual(report.strict.files, all)
})

test('strict TAP accounts for the complete baseline and intake runs', () => {
  const { base, focus, strict } = report
  assert.equal(base.tests, 1247)
  assert.equal(base.command, 'TESSERA_STRICT_RUNTIME=1 npm run check')
  assert.equal(strict.command, base.command)
  for (const run of [base, focus, strict]) {
    assert.equal(run.exitCode, 0)
    assert.equal(run.tests, run.pass)
    assert.ok(run.tests > 0)
    for (const key of ['fail', 'cancelled', 'todo', 'skipped']) assert.equal(run[key], 0)
    assert.deepEqual(run.skipReasons, [])
  }
  for (const key of ['tests', 'suites', 'pass']) assert.equal(strict[key], base[key] + focus[key])
  assert.equal(strict.namesSha256, report.preservation.combinedNamesSha256)
  assert.deepEqual(report.unresolvedFailures, [])
})

test('sampled child memory stays bounded through 1 GiB and file changes are rejected', () => {
  const { runs, mutations, progress, publication } = report.sparse
  const MiB = 2 ** 20
  assert.deepEqual(runs.map(r => r.bytes), [64, 256, 1024].map(n => n * MiB))
  for (const { bytes, allocatedBytes, child, parent, sha256, independentStreamSha256 } of runs) {
    assert.ok(allocatedBytes > 0 && allocatedBytes < bytes)
    assert.equal(sha256, independentStreamSha256)
    assert.match(sha256, /^[a-f0-9]{64}$/)
    assert.equal(child.heapFlag, '--max-old-space-size=40')
    assert.equal(child.semiSpaceFlag, '--max-semi-space-size=8')
    assert.ok(child.samples >= bytes / MiB)
    assert.ok(child.heapUsedPeak > 0 && child.heapUsedPeak <= 24 * MiB)
    assert.ok(child.heapTotalPeak >= child.heapUsedPeak && child.heapTotalPeak <= 64 * MiB)
    assert.ok(child.externalPeak > 0 && child.externalPeak <= 48 * MiB)
    assert.equal(parent.rssGrowth, parent.rssPeak - parent.rssStart)
    assert.ok(parent.rssGrowth >= 0 && parent.rssGrowth <= 128 * MiB)
  }
  for (const [key, limit] of [['heapUsedPeak', 4], ['externalPeak', 8]]) {
    const peaks = runs.map(r => r.child[key])
    assert.ok(Math.max(...peaks) - Math.min(...peaks) <= limit * MiB)
  }
  assert.equal(progress.bytesTotal, runs.at(-1).bytes)
  assert.ok(progress.distinctBytesDone.some(n => n > 0 && n < progress.bytesTotal))
  assert.deepEqual(mutations.map(m => m.mutation), ['overwrite', 'replacement', 'truncation'])
  for (const m of mutations) {
    assert.equal(m.outcome, 'rejected')
    assert.equal(m.reasonCode, 'intake/input-changed')
  }
  assert.equal(publication.length, runs.length + mutations.length)
  for (const operation of publication) assert.equal(operation.status, 'succeeded')
})
