import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const digest = path => createHash('sha256').update(read(path)).digest('hex')
const run = JSON.parse(read('qa/pg17.json'))

test('PG17 evidence names the frozen bundle and the checked-in suite launcher', () => {
  const freeze = JSON.parse(read('qa/freeze.json'))
  for (const key of ['parent', 'parentTree', 'commit', 'tree']) {
    assert.equal(run[key], freeze[key])
  }
  assert.equal(run.bundleSha256, digest('delivery/Tessera.bundle'))
  assert.equal(run.bundleSha256, freeze.digests['Tessera.bundle'])
  assert.equal(run.launcherSha256, digest('scripts/test-postgres.mjs'))
  for (const name of ['private', 'adapters', 'privacy']) {
    const path = 'test/intake-' + name + '.test.mjs'
    assert.ok(read('scripts/test-postgres.mjs').toString().includes('"' + path + '"'))
    assert.equal(digest(path), run.intakeSuites[path])
  }
})

test('live and local results reconcile with intake registrations and Node totals', () => {
  assert.equal(run.server_version, '17.12')
  assert.equal(run.command, 'npm run test:postgres')
  assert.equal(run.exit, 0)
  const cases = read('test/intake-private.test.mjs').toString().match(/^  it\("/gm).length
  // Each adapter has the same private cases, a service parent with nine
  // subtests (two resume variants), and one privacy test.
  const common = cases + 1 + 9 + 1
  const { live, pglite, memory, independent, legacyLive } = run.counts
  assert.ok(Number.isInteger(legacyLive) && legacyLive > 0)
  assert.equal(live, legacyLive + common)
  assert.equal(pglite, common + 5)
  assert.equal(memory, common + 4)
  assert.equal(independent, 1)
  assert.equal(live + pglite + memory + independent, run.tests)
  assert.equal(run.pass, run.tests)
  for (const key of ['fail', 'skipped', 'cancelled', 'todo']) assert.equal(run[key], 0)
})

test('fresh schema inventory restored and server stopped', () => {
  assert.deepEqual(run.cleanup.before, ['information_schema', 'pg_catalog', 'pg_toast', 'public'])
  assert.deepEqual(run.cleanup.after, run.cleanup.before)
  assert.equal(run.cleanup.stopExit, 0)
})
