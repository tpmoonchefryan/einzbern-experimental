import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { archiveNames, checkAssets, checkTag, names, owner } from '../scripts/signing/statement.mjs'
import { CHANNEL_VERSION, requiresOfficialSignature, verifyOfficial } from '../skill/mana-orchestrate-experimental/scripts/install.mjs'

const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))

test('the experimental packages share an exact version and require release evidence', () => {
  assert.equal(CHANNEL_VERSION, version)
  assert.match(version, /^\d+\.\d+\.\d+-experimental\.\d+$/u)
  assert.equal(name, names[0])
  assert.deepEqual(archiveNames(version), [names[0] + '-' + version + '.tar.gz', names[1] + '-' + version + '.json'])
  assert(requiresOfficialSignature(version))
  for (const kind of ['engine', 'skill', 'manifest', 'dependencies']) {
    assert.throws(() => verifyOfficial(Buffer.from('{}'), kind, '0'.repeat(64), version),
      err => err.reasonCode === 'OFFICIAL_SIGNATURE_INVALID')
  }
})

test('the tag gate checks channel identities, annotated tag objects and both source commits', () => {
  const commit = 'a'.repeat(40)
  const oid = 'b'.repeat(40)
  const ref = { ref: 'refs/tags/v' + version, object: { type: 'tag', sha: oid } }
  const tag = { sha: oid, tag: 'v' + version, object: { type: 'commit', sha: commit } }
  for (const [i, repo] of names.entries()) {
    const metadata = { full_name: owner + '/' + repo, id: [1512085825, 1512085879][i],
      owner: { id: 253097889 }, visibility: 'public' }
    assert.equal(checkTag(repo, metadata, ref, tag, version, commit), oid)
    assert.throws(() => checkTag(repo, { ...metadata, id: 0 }, ref, tag, version, commit))
    assert.throws(() => checkTag(repo, metadata, { ...ref, object: tag.object }, tag, version, commit))
    assert.throws(() => checkTag(repo, metadata, ref, tag, version, 'c'.repeat(40)))
  }
})

test('a stable draft or mutable public release cannot be delivered as Experimental', () => {
  const assets = { 'test.txt': 'a'.repeat(64) }
  const draft = { draft: true, prerelease: true,
    assets: [{ state: 'uploaded', name: 'test.txt', digest: 'sha256:' + assets['test.txt'] }] }
  checkAssets(draft, assets, true)
  assert.throws(() => checkAssets({ ...draft, prerelease: false }, assets, true))
  assert.throws(() => checkAssets({ ...draft, draft: false, immutable: false }, assets, false))
  checkAssets({ ...draft, draft: false, immutable: true }, assets, false)
})
