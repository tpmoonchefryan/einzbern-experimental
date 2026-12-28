// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempDisposableSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { inventory } from '../engine/identity.mjs'
import { initializeLibrary, createProject, deleteProject, recordMinutes } from '../.baselines/einzbern/dist/build/packages/core/src/index.js'

test('a reader holding a previous decision must recheck after succession, withdrawal or deletion', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-recheck-'))
  const home = realpathSync(temp.path)
  const device = join(home, 'device')
  const root = join(home, 'fixture.ether')
  const original = process.env
  const env = { HOME: home, EINZBERN_HOME: device, PATH: original.PATH, EINZBERN_SURFACE: 'atelier' }
  t.after(() => { process.env = original; temp.remove() })
  process.env = env
  mkdirSync(device)
  const at = n => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString().replace('.000Z', 'Z')
  const state = await initializeLibrary({ root, createdAt: at(0) })
  const project = async (externalKey, n) => {
    const state = await createProject(root, { externalKey, name: externalKey, occurredAt: at(n) })
    return state.projects.find(p => p.externalKey === externalKey).id
  }
  const source = await project('RACE-SOURCE', 1)
  const target = await project('RACE-TARGET', 2)
  const removed = await project('RACE-REMOVED', 3)
  const libraryId = state.metadata.workspaceId
  const metadata = { title: 'Orchid routing', tags: [], targetProjects: [{ libraryId, projectId: target }] }
  const write = async (n, text, change = {}) => {
    const externalKey = 'ROUTE-' + n
    const snapshot = await recordMinutes(root, {
      projectId: source, externalKey, title: 'Orchid', summary: 'Synthetic transport',
      occurredAt: at(n), decidedBy: [], linkedWorkIds: [], decisions: [text],
      decisionMetadata: [metadata], ...change,
    })
    return { head: snapshot.headEventHash, ref: snapshot.minutes.find(m => m.externalKey === externalKey).id + '#D1' }
  }
  const proof = () => inventory(root, join(home, 'personal'), device)
  const read = async ({ ref, head }, cwd = home) => {
    const cli = join(import.meta.dirname, '../.baselines/einzbern/scripts/einzbern.mjs')
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'recall-read',
      '--workspace', root, '--at', at(20), '--refs', ref, '--target-project-id', target,
      '--governance-project-id', source, '--head-event-hash', head], { cwd, env, timeout: 30000 })
    return JSON.parse(stdout)
  }
  const first = await write(5, 'Choose the east tunnel.')
  const stable = proof()
  for (const dir of [home, device]) assert.equal((await read(first, dir)).decision.text, 'Choose the east tunnel.')
  assert(stable())
  const deletion = await deleteProject(root, { id: removed, occurredAt: at(6) })
  assert(!stable())
  assert(deletion.projects.find(p => p.id === removed).tombstone)
  assert.equal((await read(first)).reasonCode, 'GOVERNANCE_STALE')
  const refreshed = { ...first, head: deletion.headEventHash }
  assert.equal((await read(refreshed)).decision.text, 'Choose the east tunnel.')
  const beforeSuccessor = proof()
  const next = await write(7, 'Use the west bridge.', { supersedes: [{ decision: first.ref, by: 'D1' }] })
  assert(!beforeSuccessor())
  const [stale, retired, active] = await Promise.all([
    read(refreshed), read({ ...first, head: next.head }, device), read(next),
  ])
  assert.equal(stale.reasonCode, 'GOVERNANCE_STALE')
  assert.equal(retired.reasonCode, 'GOVERNANCE_UNAVAILABLE')
  assert.deepEqual([stale.decision, retired.decision], [null, null])
  assert.equal(active.decision.text, 'Use the west bridge.')
  const pending = proof()
  const last = await write(8, 'Cancel routing.', { withdraws: [next.ref] })
  assert(!pending())
  for (const old of [first, next]) {
    assert.equal((await read(old)).reasonCode, 'GOVERNANCE_STALE')
    assert.equal((await read({ ...old, head: last.head })).decision, null)
  }
})
