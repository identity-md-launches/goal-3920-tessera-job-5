import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const evidence = name => JSON.parse(read('qa/' + name + '.json'));
const freeze = evidence('freeze');
const strict = evidence('strict');
const qualify = evidence('qualify');
const report = read('delivery/REPORT.md').toString();
const review = read('delivery/REVIEW.md').toString();
const guide = read('docs/intake.md').toString();
const hash = data => createHash('sha256').update(data).digest('hex');
const gitId = (type, data) => createHash('sha1')
  .update(type + ' ' + data.length + '\0').update(data).digest('hex');
const row = (...cells) => {
  const line = '| ' + cells.join(' | ') + ' |';
  assert.ok(report.split('\n').includes(line), line);
};
const code = value => '`' + value + '`';

test('delivery hashes, prerequisite, packed commit and review agree', () => {
  assert.equal(freeze.parent, '86e7ba12c6bd4057a53b194c7a877e80388a013b');
  assert.equal(freeze.parentTree, '87f89ed261525a1aa09eb04481d973a49747c42a');
  const sums = ['Tessera.bundle', 'Tessera.patch'].map(file => {
    const digest = hash(read('delivery/' + file));
    assert.equal(digest, freeze.digests[file]);
    assert.equal(digest, strict.digests[file]);
    assert.ok(report.includes(digest));
    return digest + '  ' + file;
  });
  assert.equal(read('delivery/SHA256SUMS').toString().trimEnd(), sums.join('\n'));
  const pack = read('delivery/Tessera.bundle');
  const start = pack.indexOf('\n\n') + 2;
  const [signature, prerequisite, ref] = pack.subarray(0, start).toString().trim().split('\n');
  assert.equal(signature, '# v2 git bundle');
  assert.equal(prerequisite.split(' ')[0], '-' + freeze.parent);
  assert.equal(ref, freeze.commit + ' ' + freeze.ref);
  assert.equal(pack.toString('ascii', start, start + 4), 'PACK');
  // The frozen pack starts with a non-delta commit. Skip its size varint.
  let offset = start + 12;
  assert.equal((pack[offset] >> 4) & 7, 1);
  while (pack[offset++] & 128) {}
  const commit = inflateSync(pack.subarray(offset), { maxOutputLength: 65536 });
  assert.equal(gitId('commit', commit), freeze.commit);
  assert.deepEqual(commit.toString().split('\n', 2),
    ['tree ' + freeze.tree, 'parent ' + freeze.parent]);
  assert.equal(commit.toString().match(/^parent /gm).length, 1);
  for (const key of ['parent', 'parentTree', 'commit', 'tree']) {
    assert.ok(report.includes(freeze[key]) && review.includes(freeze[key]), key);
    for (const data of [strict, ...[16,17,18].map(v => evidence('pg' + v))])
      assert.equal(data[key], freeze[key]);
  }
  assert.equal(freeze.checks.patchTree, freeze.tree);
  assert.equal(freeze.checks.fetchedTree, strict.assemblyTree);
  assert.equal(strict.assemblyTree, freeze.tree);
  assert.equal(freeze.checks.mailCommit, freeze.commit);
});

test('patch postimages match overlay and qualification except the new guide', () => {
  const patch = read('delivery/Tessera.patch').toString();
  assert.ok(patch.startsWith('From ' + freeze.commit + ' '));
  const changes = patch.split(/^diff --git a\//m).slice(1).map(section => {
    const [path, target] = section.split('\n', 1)[0].split(' b/');
    assert.equal(path, target);
    assert.ok(freeze.paths.includes(path));
    const [, before, after] = section.match(/^index ([a-f0-9]{40})\.\.([a-f0-9]{40})/m);
    assert.equal(gitId('blob', read(path)), after, path);
    return [before === '0'.repeat(40) ? 'A' : 'M', path];
  });
  assert.deepEqual(changes.map(([, p]) => p), freeze.paths);
  assert.equal(changes.filter(([s]) => s === 'A').length, 56);
  assert.equal(changes.length, 70);
  assert.deepEqual(report.match(/^[AM] .+$/gm), changes.map(c => c.join(' ')));
  assert.equal(qualify.baseCommit, freeze.parent);
  assert.equal(qualify.baseTree, freeze.parentTree);
  assert.ok(report.includes(qualify.productTree));
  assert.deepEqual(Object.keys(qualify.sha256).sort(), freeze.paths.filter(p => p !== 'docs/intake.md'));
  for (const [path, digest] of Object.entries(qualify.sha256)) assert.equal(hash(read(path)), digest, path);
});

test('strict totals preserve parent and focused labels and files', () => {
  for (const [label, run] of [['Parent', strict.base], ['Intake', strict.focus], ['Frozen', strict.strict]]) {
    row(label, code(run.command), run.files.length, run.suites, run.tests, run.pass, run.fail, run.skipped, run.exitCode);
    assert.equal(run.pass, run.tests);
    assert.equal(run.cancelled + run.todo + run.fail + run.skipped + run.exitCode, 0);
  }
  assert.equal(strict.base.tests, 1247);
  assert.equal(strict.base.tests + strict.focus.tests, strict.strict.tests);
  assert.equal(strict.strict.namesSha256, strict.preservation.combinedNamesSha256);
  assert.deepEqual([...strict.base.files, ...strict.focus.files].sort(), [...strict.strict.files].sort());
  assert.equal(qualify.strict.pass, strict.strict.pass);
});

for (const major of [16, 17, 18]) test('live SQL evidence for PostgreSQL ' + major, () => {
  const pg = evidence('pg' + major);
  const version = pg.serverVersion ?? pg.server_version;
  assert.equal(pg.query ?? pg.versionQuery, 'SHOW server_version');
  assert.equal(version.split('.')[0], String(major));
  assert.equal(pg.node, strict.runtime.node);
  assert.equal(pg.npm, strict.runtime.npm);
  assert.equal(pg.installExit ?? pg.install.exitCode, 0);
  if (pg.bundleSha256) assert.equal(pg.bundleSha256, freeze.digests['Tessera.bundle']);
  const hashes = pg.overlaySha256 ?? {
    'scripts/test-postgres.mjs': pg.launcherSha256, ...(pg.intakeSuites ?? pg.suites)
  };
  // The goal overlay excludes unchanged upstream test/postgres files.
  const overlay = Object.entries(hashes).filter(([path]) => freeze.paths.includes(path));
  assert.equal(overlay.length, 4);
  for (const [path, digest] of overlay) assert.equal(hash(read(path)), digest, path);
  const {live, pglite, memory, independent} = pg.counts;
  assert.equal(live + pglite + memory + independent, pg.tests);
  const pass = pg.passed ?? pg.pass;
  const fail = pg.failed ?? pg.fail;
  const exit = pg.exitCode ?? pg.exit;
  assert.equal(pg.tests, pass);
  assert.equal(fail + exit + pg.cancelled + pg.skipped + pg.todo, 0);
  row(version, code(pg.command), live, pglite, memory, independent, pg.tests, pass, fail, pg.skipped, exit);
  assert.deepEqual(pg.cleanup.before, pg.cleanup.after);
  assert.equal(pg.cleanup.stopExitCode ?? pg.cleanup.stopExit, 0);
});

test('guide budget arithmetic and frozen sparse samples match report', () => {
  for (const bytes of [2 ** 40, 2 ** 42]) {
    const wall = 300000 + Math.ceil(bytes / 50000);
    const stall = 60000 + Math.ceil(bytes / 2 ** 26);
    const heap = 2 ** 28 + Math.ceil(bytes / 256);
    assert.ok(wall <= 129600000 && stall <= 900000);
    assert.ok(guide.includes('| ' + [bytes,wall,stall,heap,2 ** 31].join(' | ') + ' |'));
    row(bytes, wall, stall, Math.min(heap, 2 ** 31));
  }
  const peaks = strict.sparse.runs.map(({bytes, ms, child, parent, sha256, independentStreamSha256}) => {
    row(bytes, ms, child.heapUsedPeak, child.externalPeak, child.rssPeak, parent.rssGrowth);
    assert.equal(sha256, independentStreamSha256);
    assert.equal(sha256, qualify.sparse.runs.find(r => r.bytes === bytes).sha256);
    assert.ok(child.heapUsedPeak < qualify.boundsBytes.heapUsedPeak);
    return child.heapUsedPeak;
  });
  assert.equal(peaks.length, 3);
  const spread = Math.max(...peaks) - Math.min(...peaks);
  assert.ok(spread < qualify.boundsBytes.heapUsedSpread && report.includes(String(spread)));
  assert.deepEqual(strict.sparse.mutations.map(m => m.reasonCode), Array(3).fill('intake/input-changed'));
});

test('review findings retain severity and remain open', () => {
  for (const [index, severity] of ['Medium', 'Medium', 'Low', 'Informational'].entries()) {
    const id = 'R' + (index + 1);
    const section = review.split('### ' + severity + '\n')[1].split('\n##')[0];
    assert.ok(section.includes('**' + id + ' —'));
    assert.ok(report.includes('| ' + severity + ' | ' + id + ' ·'));
  }
  for (const id of Object.keys(qualify.review).filter(k => /^[BHM]\d$/.test(k))) {
    assert.ok(qualify.review[id].startsWith('Resolved') && review.includes(id) && report.includes(id));
  }
});
