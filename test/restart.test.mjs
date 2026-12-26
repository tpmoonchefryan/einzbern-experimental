// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory } from '../engine/identity.mjs'
import { prepare, publication } from '../engine/generation.mjs'
import { localRestart, restartRecord } from '../engine/restart.mjs'

function sample(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'restart-'))
  t.after(() => tmp.remove())
  const base = realpathSync(tmp.path)
  const dir = join(base, 'private'), device = join(base, 'device')
  const root = join(base, 'library'), user = join(base, 'user'), file = join(root, 'source')
  for (const path of [dir, root, user, device]) mkdirSync(path, { mode: 0o700 })
  writeFileSync(file, 'verified data')
  const binding = { libraryId: 'library1', libraryPath: root, entry: { projectPath: base, projectId: 'p1' } }
  const fresh = () => Object.assign(inventory(root, user, device), { user })
  const proof = fresh(), since = Date.now()
  const gen = prepare({
    projectId: 'p1', workspaceId: 'library1', epoch: proof.key, expires: Infinity, coverage: { work: 1 },
    header: { workspaceId: 'library1', headEventHash: 'test-head', perPromptBytes: 400,
      governanceReview: { reasonCode: 'READY', targetProjectId: 'p1' } },
    pool: [
      { kind: 'minutes', ref: 'MIN-1#D1', key: 'MIN-1', title: 'retired', status: 'obsolete', successor: 'MIN-2#D1' },
      { kind: 'minutes', ref: 'MIN-2#D1', key: 'MIN-2', title: 'local-only-title', status: 'valid' },
    ],
  }, proof)
  const record = restartRecord(dir, 'v1', binding, proof)
  const save = () => {
    assert.equal(record.save(gen, since), true)
    return join(dir, readdirSync(dir).find(n => n.endsWith('.sealed')))
  }
  return { base, dir, device, file, root, user, binding, proof, gen, since, record, save, fresh }
}

test('private restart record reproduces the full publication and successor constraints, with no plaintext', t => {
  const { dir, binding, proof, gen, since, record, save, fresh } = sample(t)
  assert.equal(localRestart(dir, 'v1', binding, proof), undefined) // small workspace
  assert.equal(record.restore(), undefined)
  assert.deepEqual(readdirSync(dir), [])
  const file = save()
  const first = readFileSync(file)
  assert(!first.includes('local-only-title'))
  assert(!first.includes('test-head'))
  for (const name of [file, join(dir, 'restart.key')]) assert.equal(statSync(name).mode & 0o777, 0o600)
  const restored = restartRecord(dir, 'v1', binding, fresh()).restore()
  assert(restored.valid())
  assert.deepEqual(publication(restored), publication(gen))
  assert.deepEqual(restored.constraints('MIN-1#D1'), gen.constraints('MIN-1#D1'))
  assert.equal(restored.eligible.length, 1)
  assert(!restored.valid(since - 1))
  assert(!restored.valid(since + 86400001))
  save()
  assert(!first.equals(readFileSync(file)))
  assert.equal(readdirSync(dir).length, 2)
})

test('mismatched source bytes, project, endpoint, engine or device never authorize a cached view', t => {
  const { dir, device, file, user, binding, proof, save, fresh } = sample(t)
  save()
  const restore = (p, b = binding, v = 'v1') => restartRecord(dir, v, b, p).restore()
  const live = restore(proof)
  assert(live.valid())
  assert(!restore(proof, binding, 'v2'))
  for (const b of [{ ...binding, libraryId: 'library2' }, { ...binding, libraryPath: user },
    { ...binding, entry: { ...binding.entry, projectId: 'p2' } },
    { ...binding, entry: { ...binding.entry, projectPath: user } }]) assert(!restore(proof, b))
  assert(!restore(Object.assign(fresh(), { user: user + '-moved' })))
  assert(!restore(Object.assign(fresh(), { contentDigest: () => Buffer.alloc(32) })))
  assert(!restore(Object.assign(fresh(), { contentDigest: () => { throw Error('read failed') } })))
  writeFileSync(join(device, 'device.json'), '{}')
  assert(!live.valid())
  assert(!restore(fresh()))
  const current = fresh()
  writeFileSync(file, 'modified data')
  assert.throws(() => current.contentDigest(), /snapshot_changed/)
  assert(!restore(proof))
})

test('corruption, loss of key, oversized permissions and unsafe links always give a cache miss', t => {
  const { dir, base, record, save } = sample(t)
  const file = save(), key = join(dir, 'restart.key')
  const copy = readFileSync(file)
  for (const index of [0, 32, 45, 63, copy.length - 1]) {
    const bad = Buffer.from(copy)
    bad[index] ^= 1
    writeFileSync(file, bad)
    assert(!record.restore())
  }
  writeFileSync(file, copy.subarray(0, 59))
  assert(!record.restore())
  writeFileSync(file, copy)
  for (const path of [dir, file, key]) {
    const mode = statSync(path).mode & 0o777
    chmodSync(path, mode | 0o040)
    assert(!record.restore())
    chmodSync(path, mode)
    assert(record.restore())
  }
  for (const path of [file, key]) {
    const other = join(base, 'other')
    linkSync(path, other)
    assert(!record.restore())
    unlinkSync(other)
    renameSync(path, other)
    symlinkSync(other, path)
    assert(!record.restore())
    unlinkSync(path)
    renameSync(other, path)
    assert(record.restore())
  }
  unlinkSync(key)
  assert(!record.restore())
  assert.deepEqual(readdirSync(dir), [file.split('/').at(-1)])
  writeFileSync(key, Buffer.alloc(32), { mode: 0o600 })
  assert(!record.restore())
})

test('no future, expired, incomplete or unverified generation can populate a restart slot', t => {
  const { gen, since, dir, record, root, binding, proof, save } = sample(t)
  assert(!record.save(gen, since + 60000))
  assert(!record.save(gen, since - 86400001))
  assert(!record.save({ ...gen, expires: since - 1 }, since))
  assert(!record.save({ ...gen, valid: () => false }, since))
  assert(!record.save({ ...gen, epoch: 'wrong' }, since))
  assert(!record.save({ ...gen, header: { ...gen.header, governanceReview: {
    reasonCode: 'GOVERNANCE_INCOMPLETE', targetProjectId: 'p1' } } }, since))
  assert(!restartRecord(root, 'v1', binding, proof).save(gen, since))
  assert.deepEqual(readdirSync(dir), [])
  save()
  const until = Date.now() + 10000
  assert(record.save({ ...gen, expires: until }, since))
  const restored = record.restore()
  assert(restored.valid(until))
  assert(!restored.valid(until + 1))
  chmodSync(dir, 0o755)
  assert(!record.save(gen, since))
})
