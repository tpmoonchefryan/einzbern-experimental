import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { materializeCopy, rehearse } from '../engine/recovery.mjs'

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-recovery-'))
  t.after(() => temp.remove())
  const root = realpathSync(temp.path)
  const origin = join(root, 'original')
  const copy = join(root, 'copy')
  mkdirSync(join(origin, 'crest'), { recursive: true })
  writeFileSync(join(origin, 'crest', 'entry'), 'card')
  writeFileSync(join(origin, 'not-in-manifest'), 'local')
  const entry = { path: 'crest/entry', bytes: 4, sha256: createHash('sha256').update('card').digest('hex') }
  return { origin, copy, entry }
}

test('restore copies exactly the witnessed files into an unused destination', t => {
  const { origin, copy, entry } = fixture(t)
  materializeCopy(origin, copy, { files: [entry] })
  assert.deepEqual(readdirSync(copy), ['crest'])
  assert.equal(readFileSync(join(copy, 'crest/entry'), 'utf8'), 'card')
  assert.throws(() => materializeCopy(origin, copy, { files: [entry] }), /EEXIST/)
  assert.throws(() => materializeCopy(origin, origin, { files: [entry] }), /EEXIST/)
  assert.equal(readFileSync(join(origin, 'not-in-manifest'), 'utf8'), 'local')
})

test('changed bytes, symlink sources, and escaping paths prevent a verified backup', t => {
  const { origin, copy, entry } = fixture(t)
  const write = (suffix, row) => materializeCopy(origin, copy + suffix, { files: [row] })
  writeFileSync(join(origin, entry.path), 'edit')
  assert.throws(() => write('edited', entry), /copy mismatch/)
  symlinkSync(join(origin, entry.path), join(origin, 'link'))
  assert.throws(() => write('link', { ...entry, path: 'link' }), /source changed/)
  assert.throws(() => write('escape', { ...entry, path: '../link' }), /invalid snapshot path/)
})

test('an edited backup manifest cannot be used to start a recovery drill', async t => {
  const { origin } = fixture(t)
  writeFileSync(join(origin, 'manifest.json'), '{}')
  writeFileSync(join(origin, 'verified.json'), JSON.stringify({ verified: true, digest: 'different' }))
  await assert.rejects(rehearse(origin), /unverified snapshot/)
})
