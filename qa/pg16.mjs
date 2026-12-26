import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const sha256 = path => createHash('sha256').update(read(path)).digest('hex');
const evidence = JSON.parse(read('qa/pg16.json'));

test('PG16 evidence identifies the frozen bundle and patch', () => {
  const freeze = JSON.parse(read('qa/freeze.json'));
  for (const key of ['parent', 'parentTree', 'commit', 'tree']) {
    assert.match(evidence[key], /^[0-9a-f]{40}$/);
    assert.equal(evidence[key], freeze[key]);
  }
  const sums = read('delivery/SHA256SUMS').toString().trim().split('\n');
  for (const file of ['Tessera.bundle', 'Tessera.patch']) {
    const hash = sha256('delivery/' + file);
    assert.ok(sums.includes(hash + '  ' + file));
    if (file.endsWith('.bundle')) assert.equal(hash, evidence.bundleSha256);
  }
  const header = read('delivery/Tessera.bundle').subarray(0, 512).toString().split('\n');
  assert.ok(header.includes(evidence.commit + ' ' + freeze.ref));
  assert.ok(header.some(line => line.startsWith('-' + evidence.parent + ' ')));
});

test('launcher lists all seven suites and overlay intake tests match the freeze', () => {
  const launcher = 'scripts/test-postgres.mjs';
  assert.equal(sha256(launcher), evidence.launcherSha256);
  const suites = [...read(launcher).toString().matchAll(/"(test\/[^"]+\.test\.mjs)"/g)]
    .map(match => match[1]);
  assert.equal(suites.length, 7);
  assert.deepEqual(Object.keys(evidence.suites).sort(), suites.sort());
  // The four original test/postgres files live only in the pinned base.
  const intake = suites.filter(path => path.startsWith('test/intake-'));
  assert.equal(intake.length, 3);
  for (const suite of intake) assert.equal(sha256(suite), evidence.suites[suite], suite);
});

test('PG16 counts reconcile across adapters and the schema inventory was restored', () => {
  assert.equal(evidence.server_version, '16.16');
  assert.equal(evidence.sha256, 'f668fbc685cdcb71d6a82f57035bed7d97b059e2d8a1d3adf317ec36c5e861d2');
  assert.equal(evidence.command, 'npm run test:postgres');
  const {live, pglite, memory, independent} = evidence.counts;
  assert.equal(live, 66 + 10 + 10 + 1);
  assert.equal(pglite, 21 + 5);
  assert.equal(memory, 21 + 4);
  assert.equal(independent, 1);
  assert.equal(evidence.tests, live + pglite + memory + independent);
  assert.equal(evidence.pass, evidence.tests);
  for (const key of ['exit', 'installExit', 'fail', 'cancelled', 'skipped', 'todo'])
    assert.equal(evidence[key], 0, key);
  assert.deepEqual(evidence.failures, []);
  assert.deepEqual(evidence.cleanup.before, ['information_schema', 'pg_catalog', 'pg_toast', 'public']);
  assert.deepEqual(evidence.cleanup.after, evidence.cleanup.before);
  assert.equal(evidence.cleanup.stopExit, 0);
  assert.equal(evidence.focused.pass, 24);
  assert.equal(evidence.focused.exit, 0);
});
