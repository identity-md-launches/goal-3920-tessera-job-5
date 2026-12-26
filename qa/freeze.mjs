import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const freeze = JSON.parse(read('qa/freeze.json'))
const bundle = read('delivery/Tessera.bundle')
const patch = read('delivery/Tessera.patch')
const oid = (kind, bytes) => createHash('sha1')
  .update(kind + ' ' + bytes.length + '\0').update(bytes).digest('hex')

test('both delivery files match the recorded SHA-256 digests', () => {
  const sums = {}
  for (const [name, bytes] of [['Tessera.bundle', bundle], ['Tessera.patch', patch]]) {
    sums[name] = createHash('sha256').update(bytes).digest('hex')
  }
  assert.deepEqual(sums, freeze.digests)
  assert.equal(read('delivery/SHA256SUMS').toString(),
    Object.entries(sums).map(([name, hash]) => hash + '  ' + name + '\n').join(''))
})

test('one bundle ref and one commit directly on the pinned prerequisite', () => {
  assert.equal(freeze.parent, '86e7ba12c6bd4057a53b194c7a877e80388a013b')
  assert.equal(freeze.parentTree, '87f89ed261525a1aa09eb04481d973a49747c42a')
  const end = bundle.indexOf('\n\n')
  assert.ok(end > 0)
  const header = bundle.subarray(0, end).toString().split('\n')
  assert.equal(header.length, 3)
  assert.equal(header[0], '# v2 git bundle')
  assert.equal(header[1].split(' ')[0], '-' + freeze.parent)
  assert.equal(header[2], freeze.commit + ' ' + freeze.ref)
  assert.match(freeze.ref, /^refs\/heads\/[\w-]+$/)
  const pack = bundle.subarray(end + 2)
  assert.equal(pack.toString('ascii', 0, 4), 'PACK')
  assert.deepEqual(createHash('sha1').update(pack.subarray(0, -20)).digest(), pack.subarray(-20))

  // This frozen pack starts with an undeltified commit. Skip its variable-length size.
  let pos = 12
  assert.equal((pack[pos] >> 4) & 7, 1)
  while (pack[pos++] & 128) assert.ok(pos < 22)
  const commit = inflateSync(pack.subarray(pos), { maxOutputLength: 8192 })
  assert.equal(oid('commit', commit), freeze.commit)
  const [headers, message] = commit.toString().split('\n\n')
  assert.deepEqual(headers.split('\n').filter(line => /^(tree|parent) /.test(line)),
    ['tree ' + freeze.tree, 'parent ' + freeze.parent])
  assert.equal(commit.toString(), headers + '\n\n' + message)
  assert.doesNotMatch(message, /^[\w-]+:/m)
  assert.equal(freeze.checks.patchTree, freeze.tree)
  assert.equal(freeze.checks.fetchedTree, freeze.tree)
})

test('full-index patch postimages equal every frozen overlay file', () => {
  const [mail, ...files] = patch.toString().split(/^diff --git /m)
  assert.ok(mail.startsWith('From ' + freeze.commit + ' '))
  assert.ok(files.length > 0)
  const paths = files.map(file => {
    const [, path] = file.match(/^a\/(\S+) b\/\1\n/)
    assert.match(path, /^(docs|schemas|scripts|src|test)\/[\w./-]+$/)
    assert.doesNotMatch(path, /(^|\/)(scratch|\.\.?|node_modules)\//)
    const [, postimage] = file.match(/^index [a-f0-9]{40}\.\.([a-f0-9]{40})(?: 100644)?$/m)
    assert.equal(oid('blob', read(path)), postimage, path)
    return path
  })
  assert.deepEqual(paths, freeze.paths)
  assert.equal(new Set(paths).size, paths.length)
})
