// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { readUstar } from '../.baselines/einzbern/scripts/lib/tar.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// A reproducible archive can still contain a stale Skill. Compare the actual
// engine payload with the independent companion archive before installation.
export function verifyCompanion(engine, companion, version, modelManifestSha256) {
  const root = 'einzbern-experimental-' + version + '/'
  const prefix = root + 'skill/mana-orchestrate/'
  const skill = new Map()
  let manifest
  for (const { path, bytes } of readUstar(gunzipSync(engine))) {
    assert(path.startsWith(root), 'unexpected engine root')
    if (path === root + 'emx/runtime/models.json') manifest = digest(bytes)
    if (!path.startsWith(root + 'skill/')) continue
    assert(path.startsWith(prefix), 'unexpected second Skill')
    skill.set(path.slice(prefix.length), digest(bytes))
  }
  assert.equal(manifest, modelManifestSha256, 'packaged model manifest differs')
  assert(skill.has('SKILL.md') && skill.has('scripts/install.mjs'), 'missing managed Skill')
  const archive = JSON.parse(companion)
  assert.equal(archive.schemaVersion, 'einzbern.mana-orchestrate.archive.v1')
  for (const { type, path, contentBase64, sha256 } of archive.entries) {
    assert.equal(type, 'file')
    assert.equal(digest(Buffer.from(contentBase64, 'base64')), sha256, path)
    assert.equal(skill.get(path), sha256, 'companion differs at ' + path)
    skill.delete(path)
  }
  assert.equal(skill.size, 0, 'missing companion files')
  return { files: archive.entries.length, packagedModelManifestSha256: manifest }
}
