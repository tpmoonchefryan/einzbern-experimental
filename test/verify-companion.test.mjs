// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { writeUstar } from '../.baselines/einzbern/scripts/lib/tar.mjs'
import { verifyCompanion } from '../scripts/verify-companion.mjs'

const version = '6.0.0-experimental.6'
const root = 'einzbern-experimental-' + version + '/'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const models = Buffer.from('fixture manifest')
const files = ['SKILL.md', 'scripts/install.mjs'].map(path => ({ path, bytes: Buffer.from(path) }))
const payload = [
  { path: root + 'emx/runtime/models.json', bytes: models },
  ...files.map(({ path, bytes }) => ({ path: root + 'skill/mana-orchestrate/' + path, bytes })),
]
const pack = items => gzipSync(writeUstar(items))
const engine = pack(payload)
const companion = items => JSON.stringify({
  schemaVersion: 'einzbern.mana-orchestrate.archive.v1',
  entries: items.map(({ path, bytes }) => ({
    path, type: 'file', sha256: digest(bytes), contentBase64: bytes.toString('base64'),
  })),
})

test('the engine includes exactly the companion files and the selected model manifest', () => {
  assert.deepEqual(verifyCompanion(engine, companion(files), version, digest(models)),
    { files: files.length, packagedModelManifestSha256: digest(models) })
  assert.throws(() => verifyCompanion(engine, companion(files), version, digest('other')), /model manifest/)
  const extra = pack([...payload, { path: root + 'skill/other/SKILL.md', bytes: models }])
  assert.throws(() => verifyCompanion(extra, companion(files), version, digest(models)), /second Skill/)
})

test('missing, duplicate and independently valid but stale companion entries fail', () => {
  const verify = items => verifyCompanion(engine, companion(items), version, digest(models))
  assert.throws(() => verify(files.slice(0, 1)), /missing companion/)
  assert.throws(() => verify([...files, files[0]]), /companion differs/)
  assert.throws(() => verify([files[0], { ...files[1], bytes: Buffer.from('old') }]), /companion differs/)
})
