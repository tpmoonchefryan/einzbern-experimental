// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legacyFixture } from '../eval/legacy-acceptance-fixture.mjs'
import { workAcceptanceProblems } from '../.baselines/einzbern/dist/build/packages/core/src/work-acceptance.js'
import { workContent } from '../.baselines/einzbern/dist/build/packages/core/src/work-content.js'
import { workflowStatus } from '../.baselines/einzbern/dist/build/packages/core/src/work-validation.js'
import { applyWorkBatch } from '../.baselines/einzbern/dist/build/packages/core/src/work-batch.js'
import { transitionWork, transitionWorkDelta, validateWorkspace } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'

const find = (state, id) => state.work.find(row => row.id === id)
const problems = (state, id) => workAcceptanceProblems(state.work, find(state, id), { done: true })

test('legacy validation retains original observations after ancestor expansion without authorizing closure', async t => {
  const { workspace, before, state, candidate, stories, epics, init, signoff, at } = await legacyFixture(t)
  const minutes = view => view.minutes.find(row => row.id + '#D1' === signoff)
  assert.deepEqual(minutes(before), minutes(state))
  assert.deepEqual(minutes(state).linkedWorkIds.toSorted(), stories.toSorted())
  assert(minutes(state).decisions[0].includes(candidate))
  const counts = []
  for (const id of stories) {
    const record = find(state, id)
    assert.equal(record.status, 'done')
    assert.equal(workflowStatus(record), 'validated')
    const content = workContent(record)
    assert.deepEqual(content.evidence, workContent(find(before, id)).evidence)
    assert.deepEqual(problems(before, id), [])
    const wrong = workAcceptanceProblems(before.work, find(before, id), { done: true, codeVersion: 'other' })
    assert.deepEqual(wrong, content.acceptance.map(a => 'acceptance:' + a.id + ':evidence:missing'))
    assert.deepEqual(problems(state, id), content.acceptance.map(a => 'acceptance:' + a.id + ':evidence:missing'))
    counts.push(content.evidence.length)
    for (const status of ['done', 'cancelled', 'active']) {
      assert.throws(() => transitionWorkDelta({ id, status, occurredAt: at() })(state), error => {
        if (id === stories[0]) t.diagnostic(JSON.stringify({ status, code: error.reasonCode, message: error.message }))
        assert.equal(error.reasonCode, status === 'done' ? 'WORK_CONTENT_INCOMPLETE' : 'INVALID_TRANSITION')
        if (status !== 'done') assert.equal(error.message, 'done:' + status)
        else assert(problems(state, id).every(p => error.message.includes(p)))
        return true
      })
    }
  }
  assert.equal(counts.reduce((a, b) => a + b), 22)
  t.diagnostic(JSON.stringify({ counts, before: 22, after: 0, signoff }))
  assert.deepEqual([init, ...epics].map(id => workflowStatus(find(state, id))),
    ['pending-validate', 'pending-validate', 'pending-validate', 'validated'])
  for (const id of [init, epics[0], epics[1]]) {
    assert(problems(state, id).some(issue => issue.endsWith(':evidence:missing')))
    assert.throws(() => transitionWorkDelta({ id, status: 'done', occurredAt: at() })(state), /INIT acceptance/)
  }
  assert.deepEqual(problems(state, epics[2]), [])
  assert.equal(workContent(find(state, epics[2])).evidence.length, 8)
  assert.throws(() => transitionWorkDelta({ id: epics[2], status: 'done', occurredAt: at() })(state), /live non-terminal work/)
  for (const status of ['done', 'cancelled']) {
    const members = stories.map(id => ({ verb: 'work-transition', id, status }))
    await assert.rejects(applyWorkBatch(workspace, { schemaVersion: 'tcrn.work-batch.v1', members }, { occurredAt: at() }), error => {
      assert.equal(error.reasonCode, 'WORK_BATCH_REFUSED')
      const report = JSON.parse(error.message)
      t.diagnostic(error.message)
      assert.equal(report.failed.index, 0)
      assert.equal(report.failed.reasonCode, status === 'done' ? 'WORK_CONTENT_INCOMPLETE' : 'INVALID_TRANSITION')
      assert.deepEqual(report.notEvaluated, [1, 2, 3, 4, 5])
      return true
    })
  }
  const reread = await validateWorkspace(workspace)
  assert.equal(reread.headEventHash, state.headEventHash)
  assert.deepEqual(reread.work, state.work)
})

test('unchanged scope uses normal closure with revision checks and crash recovery', async t => {
  const { workspace, state, stories, at } = await legacyFixture(t, { expand: false })
  const [one, ...others] = stories
  const member = id => ({ verb: 'work-transition', id, status: 'done', expectedRevision: find(state, id).revision })
  const single = input => transitionWork(workspace, { ...member(one), occurredAt: at(), ...input })
  const batch = (members, crashAt) => applyWorkBatch(workspace, { schemaVersion: 'tcrn.work-batch.v1', members }, { occurredAt: at(), crashAt })
  await assert.rejects(single({ expectedRevision: 1 }), /revision changed/)
  await assert.rejects(single({ crashAt: 'before-write' }), { reasonCode: 'WORKSPACE_FAULT_INJECTED' })
  assert.equal((await validateWorkspace(workspace)).headEventHash, state.headEventHash)
  const first = await single()
  assert.equal(workflowStatus(find(first, one)), 'done')
  await assert.rejects(single(), /revision changed/)
  const members = others.map(member)
  await assert.rejects(batch([...members, member(one)]), /revision changed/)
  assert.equal((await validateWorkspace(workspace)).headEventHash, first.headEventHash)
  await assert.rejects(batch(members, 'after-event-commit'), { reasonCode: 'WORKSPACE_FAULT_INJECTED' })
  const committed = await validateWorkspace(workspace)
  for (const id of stories) {
    assert.equal(workflowStatus(find(committed, id)), 'done')
    assert.deepEqual(workContent(find(committed, id)), workContent(find(state, id)))
  }
  await assert.rejects(batch(members), /revision changed/)
  assert.equal((await validateWorkspace(workspace)).headEventHash, committed.headEventHash)
})
