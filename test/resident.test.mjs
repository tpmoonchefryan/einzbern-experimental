import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, writeFileSync, mkdirSync, symlinkSync, renameSync, utimesSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expiry } from '../engine/generation.mjs'
import { bindingFor, confirmScope, inventory } from '../engine/identity.mjs'
import { finderMetadata } from '../engine/finder.mjs'
import { decide } from '../policies/resident.mjs'
import { compileConstraints, candidateHits } from '../engine/delivery.mjs'
import { Journal } from '../traces/store.mjs'
import { safeTarget } from '../engine/recovery.mjs'

function temp(t) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-test-'))
  t.after(() => dir.remove())
  return dir.path
}

test('source changes include same-size overwrites with restored mtime, renames, new sources and disable', t => {
  const device = temp(t)
  const root = join(device, 'Ether')
  const user = join(device, 'personal')
  mkdirSync(root)
  const file = join(root, 'manifest.json')
  writeFileSync(file, '1')
  const old = statSync(file)
  const proof = () => inventory(root, user, device)
  let current = proof()
  assert(current())
  writeFileSync(file, '9')
  utimesSync(file, old.atime, old.mtime)
  assert(!current())
  current = proof()
  renameSync(file, file + '.bak')
  assert(!current())
  current = proof()
  mkdirSync(user)
  assert(!current())
  current = proof()
  writeFileSync(join(device, 'user-disabled'), '')
  assert(!current())
  symlinkSync(file + '.bak', file)
  assert.throws(proof, /unsafe_source/)
})

test('a moved binding or changed personal store invalidates the reply', async t => {
  const device = temp(t)
  const root = join(device, 'Ether')
  const req = { cwd: device, workspace: root, project: 'p' }
  const entry = { projectId: 'p', projectPath: req.cwd }
  const original = { via: 'project-path', libraryId: 'library', libraryPath: root, entry }
  const resolved = await bindingFor(req, async () => original)
  const proof = () => true
  const { readUserCrestPath } = await import('../.baselines/einzbern/dist/build/packages/core/src/machine-settings.js')
  proof.user = await readUserCrestPath(device)
  const confirm = value => confirmScope(req, async () => value, resolved, proof, device)
  await confirm(original)
  await assert.rejects(confirm({ ...original, libraryId: 'other' }), /scope_mismatch/)
  await assert.rejects(confirm({ ...original, via: 'git-remote' }), /scope_mismatch/)
  await assert.rejects(confirm({ ...original, entry: { ...entry, projectId: 'q' } }), /scope_mismatch/)
  proof.user = device
  await assert.rejects(confirm(original), /scope_mismatch/)
})

test('only bounded regular Finder metadata is recognized', async t => {
  const dir = temp(t)
  const file = join(dir, '.DS_Store')
  const bytes = Buffer.alloc(6148)
  bytes.writeUInt32BE(1)
  bytes.write('Bud1', 4)
  bytes.writeUInt32BE(4096, 8)
  bytes.writeUInt32BE(2048, 12)
  writeFileSync(file, bytes)
  assert(await finderMetadata(dir))
  writeFileSync(file, 'not a finder file')
  assert(!await finderMetadata(dir))
  renameSync(file, file + '1')
  symlinkSync(file + '1', file)
  assert(!await finderMetadata(dir))
  for (const name of ['../other', '/tmp/not-here', '', 'part//file']) assert.throws(() => safeTarget(dir, name))
})

test('freshness proof has an explicit time boundary', () => {
  assert.equal(expiry([{ lastVerified: '2026-01-01T00:00:00Z', stalenessPolicy: { maximumAgeDays: 1 } }]),
    Date.parse('2026-01-02T00:00:00Z'))
  assert.equal(expiry([]), Infinity)
})

const request = { slot: 'R', query: 'STORY-1', limit: 3, at: '2026-12-26T00:00:00Z' }
function sample(valid = () => true) {
  const pool = [
    { ref: 'work:11', key: 'STORY-1', kind: 'work', recordKind: 'Story', status: 'valid',
      decidedIn: ['minutes:a'], title: 'Work', text: 'Work', revision: '1' },
    { ref: 'minutes:a#D1', key: 'MIN-1', kind: 'minutes', status: 'obsolete', successor: 'minutes:b#D2',
      text: 'old', title: 'Old', revision: '2' },
    { ref: 'minutes:b#D2', key: 'MIN-2', kind: 'minutes', status: 'valid', text: 'new', title: 'New', revision: '3' },
    { ref: 'minutes:c#D1', key: 'MIN-3', kind: 'minutes', status: 'valid', text: 'extra', title: 'Extra', revision: '4' },
  ]
  return { header: { perPromptBytes: 1600, headEventHash: 'h' }, pool, valid, projectId: 'p',
    eligible: pool.filter(c => c.status === 'valid'), hits: candidateHits(pool), constraints: compileConstraints(pool) }
}
const model = { projected: async () => ({ ranked: [{ ref: 'minutes:c#D1', score: 0.7 }], reason_code: 'RANKED' }) }

test('resident revalidates sources after inference and never emits obsolete references', async () => {
  let count = 0
  await assert.rejects(decide(sample(() => ++count === 1), model, request), /snapshot_changed/)
  const answer = await decide(sample(), model, request)
  assert.deepEqual(answer.result.refs, ['work:11', 'minutes:b#D2', 'minutes:c#D1'])
  const unrelated = await decide(sample(), model, { ...request, slot: 'W', kind: 'minutes' })
  assert.deepEqual(unrelated.response.suggestions, [])
  const w = await decide(sample(), model, { ...request, slot: 'W', kind: 'minutes', query: 'extra' })
  assert.deepEqual(w.response.suggestions, ['minutes:c#D1'])
  assert(!('relation_pred' in w.response))
})

test('shared pool receipts recover per-query pins and complete rankings', async t => {
  const journal = new Journal(temp(t))
  t.after(() => journal.close())
  const gen = sample()
  const a = await decide(gen, model, request)
  const b = await decide(gen, model, { ...request, query: 'generic' })
  for (const result of [a, b]) journal.enqueue(result, { emitted: true })
  journal.flush()
  assert.equal(journal.dropped, 0)
  assert.equal(journal.db.prepare('SELECT count(*) AS n FROM pools').get().n, 1)
  const row = (answer, k) => journal.history(answer.trace.trace_id).find(r => r.kind === k).payload
  assert.equal(row(a, 'pool').candidates[0][3], 'mandatory')
  assert.equal(row(b, 'pool').candidates[0][3], 'optional')
  assert.deepEqual(row(b, 'decision').ranking, [['minutes:c#D1', 0.7]])
})
