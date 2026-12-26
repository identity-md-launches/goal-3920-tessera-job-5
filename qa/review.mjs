import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { inflateSync } from 'node:zlib';

// Independent pins for this review. A new freeze needs a new review.
const parent = '86e7ba12c6bd4057a53b194c7a877e80388a013b';
const parentTree = '87f89ed261525a1aa09eb04481d973a49747c42a';
const commit = '41a02ec5fda9b0248a7d3d2904387fc5bb0bc505';
const tree = '1c739cfa7678280ffb2637073f88ca61cb54e3c8';
const digests = {
  'Tessera.bundle': '4ae9677c276903bd35ef4cb8a62ec81cdfc33ac205373e8cb3bf374ea3a0da69',
  'Tessera.patch': '8200f3607a171032c9305d5d5668ab8b34ccaa52d6db33492331be78562a2384',
};
const read = path => readFileSync(new URL('../' + path, import.meta.url));
const freeze = JSON.parse(read('qa/freeze.json'));
const objectId = (kind, bytes) => createHash('sha1')
  .update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');

test('both delivery files match the reviewed bytes and checksum list', () => {
  assert.deepEqual(freeze.digests, digests);
  const sums = Object.entries(digests).map(([name, hash]) => {
    assert.equal(createHash('sha256').update(read('delivery/' + name)).digest('hex'), hash, name);
    return hash + '  ' + name;
  });
  assert.deepEqual(read('delivery/SHA256SUMS').toString().trimEnd().split('\n').sort(), sums.sort());
});

test('the first packed object is the reviewed single-parent commit', () => {
  const bundle = read('delivery/Tessera.bundle');
  const start = bundle.indexOf('\n\n') + 2;
  const header = bundle.subarray(0, start - 2).toString().split('\n');
  assert.equal(header.length, 3);
  assert.equal(header[0], '# v2 git bundle');
  assert.equal(header[1].split(' ')[0], '-' + parent);
  assert.equal(header[2], commit + ' refs/heads/intake-job5');
  assert.equal(bundle.toString('ascii', start, start + 4), 'PACK');
  assert.equal(bundle.readUInt32BE(start + 4), 2);
  let offset = start + 12;
  // This frozen pack starts with a non-delta commit. Skip its variable-length size.
  assert.equal((bundle[offset] >> 4) & 7, 1);
  while (bundle[offset++] & 128) assert.ok(offset < start + 24);
  const body = inflateSync(bundle.subarray(offset), { maxOutputLength: 65536 });
  assert.equal(objectId('commit', body), commit);
  assert.deepEqual(body.toString().split('\n\n')[0].split('\n')
    .filter(line => /^(tree|parent) /.test(line)), ['tree ' + tree, 'parent ' + parent]);
  const review = read('delivery/REVIEW.md').toString();
  for (const [key, id] of Object.entries({ parent, parentTree, commit, tree })) {
    assert.equal(freeze[key], id);
    assert.ok(review.includes(id), key);
  }
});

test('all 70 full-index patch postimages equal the offline overlay blobs', () => {
  const patch = read('delivery/Tessera.patch').toString();
  assert.ok(patch.startsWith('From ' + commit + ' '));
  const sections = patch.split(/^diff --git /m).slice(1);
  assert.equal(sections.length, 70);
  const paths = sections.map(section => {
    const match = /^a\/((?:src|test|docs|schemas|scripts)\/[\w./-]+) b\/\1\n(?:new file mode 100644\n)?index ([a-f0-9]{40})\.\.([a-f0-9]{40})(?: 100644)?\n/.exec(section);
    assert.ok(match, 'unexpected patch path or mode');
    const [, path, before, after] = match;
    assert.ok(!path.split('/').includes('..'));
    if (path.startsWith('test/')) assert.equal(before, '0'.repeat(40), path);
    assert.equal(objectId('blob', read(path)), after, path);
    return path;
  });
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(paths.sort(), [...freeze.paths].sort());
});

test('four maximum files fit both counters and the default wall budget', async () => {
  // Load the reviewed standalone policy only. No compiler install or dist required.
  const source = read('src/intake/policy.ts');
  assert.equal(objectId('blob', source), '51b7bcce0e0bfa73024854c17ae6e269b796c788');
  const js = stripTypeScriptTypes(source.toString(), { mode: 'transform' });
  const policy = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const defaults = policy.DEFAULT_INTAKE_LIMITS;
  const accounting = policy.createPackageAccounting(defaults);
  const tib = 1n << 40n;
  assert.throws(() => accounting.addEntry({ path: 'too-big', declaredBytes: tib + 1n }),
    { code: 'intake/entry-too-large' });
  for (let i = 0; i < 4; i++) {
    accounting.addEntry({ path: 'part-' + i, declaredBytes: tib });
    accounting.addActualBytes(tib);
  }
  assert.throws(() => accounting.addEntry({ path: 'extra', declaredBytes: 1n }),
    { code: 'intake/package-too-large' });
  assert.throws(() => accounting.addActualBytes(1n), { code: 'intake/package-too-large' });
  assert.equal(accounting.totalDeclaredBytes, 4n * tib);
  assert.equal(accounting.totalActualBytes, 4n * tib);
  const wall = policy.evaluateTimeBudgetMs(defaults.time, accounting.totalActualBytes);
  assert.equal(wall, 300_000 + Math.ceil(Number(4n * tib) / 50_000));
  assert.ok(wall < policy.MAX_WALL_CLOCK_MS);
  assert.equal(policy.evaluateTimeBudgetMs(defaults.inactivity, 4n * tib), 125_536);
  assert.equal(policy.evaluateHeapBudgetBytes(defaults.heap, 4n * tib), 2n << 30n);
});
