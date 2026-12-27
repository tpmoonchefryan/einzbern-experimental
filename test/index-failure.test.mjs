// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { warmIndex, recover } from '../hosts/recovery.mjs'
import { createIndex } from '../policies/availability.mjs'

const binding = { libraryId: 'workspace', libraryPath: '/fixture', entry: { projectId: 'project', projectPath: '/work' } }
const proof = { user: '/private' }
const options = { pause() {}, now: () => 0 }
const ready = { R: 'ready', minutes: 'ready', card: 'ready' }
const reply = (indexes, indexErrors) => ({ epoch: 'a', response: {
  head: 'one', indexes, indexErrors, indexReady: Object.values(indexes).every(value => value === 'ready'),
} })

test('failure reporting is bounded and a fresh start clears the failed index only', async () => {
  const calls = []
  const idx = createIndex({ eligible: [{ kind: 'minutes', status: 'valid' }], valid: () => true },
    async slot => { calls.push(slot); if (calls.length === 2) throw Error('index_busy') })
  await idx.start('R')
  await assert.rejects(idx.start('minutes'), /index_busy/)
  assert.deepEqual(idx.failures(), { minutes: 'index_busy' })
  await idx.start('R')
  await idx.start('minutes')
  assert.deepEqual(calls, ['R', 'W', 'W'])
  assert.deepEqual(idx.failures(), {})
  const bad = createIndex({ eligible: [{}], valid: () => true }, async () => { throw Error('private source path') })
  await assert.rejects(bad.start('R'))
  assert.deepEqual(bad.failures(), { R: 'index_failed' })
  assert.deepEqual(bad.stages(), { R: 'unknown' })
  const stale = createIndex({ eligible: [{}], valid: () => false }, () => assert.fail())
  await assert.rejects(stale.start('R'))
  assert.deepEqual(stale.stages(), { R: 'generation' })
})

test('warm retries a confirmed busy cause with fresh proofs and a visible first-attempt failure', async () => {
  const starts = []
  const answer = await warmIndex((start, ctrl) => {
    ctrl.checkScope(binding, proof)
    starts.push(start)
    if (starts.length === 1) return reply({ ...ready, R: 'building' })
    if (starts.length === 2) return reply({ ...ready, R: 'failed', minutes: 'failed' },
      { R: 'index_busy', minutes: 'index_busy' })
    return reply(ready)
  }, true, options)
  assert.deepEqual(starts, [true, false, true])
  assert.deepEqual(answer.diagnostic.retries, ['index_busy'])
  assert.equal(answer.diagnostic.attempts, 2)
  assert.equal(answer.diagnostic.retryDetails[0].reason, 'index_busy')
  assert(answer.response.indexReady)
})

test('unknown, damaged, inconsistent and mixed causes cannot be retried as storage contention', async () => {
  for (const [errors, expected] of [
    [undefined, 'index_failed'], [{ R: 'index_busy' }, 'index_failed'],
    [{ R: 'index_busy', card: 'index_corrupt' }, 'index_failed'],
    [{ R: 'index_busy', card: 'index_busy', minutes: 'index_storage' }, 'index_failed'],
    [{ R: 'database is locked', card: 'database is locked' }, 'index_failed'],
    [{ R: 'index_corrupt', card: 'index_corrupt' }, 'index_corrupt'],
    [{ R: 'index_storage', card: 'index_storage' }, 'index_storage'],
    [{ R: 'worker_failure', card: 'worker_failure' }, 'worker_failure'],
  ]) {
    let calls = 0
    await assert.rejects(warmIndex((start, ctrl) => {
      calls++
      ctrl.checkScope(binding, proof)
      return reply({ ...ready, R: 'failed', card: 'failed' }, errors)
    }, true, options), err => err.message === expected && err.diagnostic.retries.length === 0)
    assert.equal(calls, 1)
  }
})

test('a diagnostic retains failed slots and typed phases through retries without accepting untrusted text', async t => {
  const prior = process.env.EMX_DIAGNOSTIC
  t.after(() => {
    if (prior === undefined) delete process.env.EMX_DIAGNOSTIC
    else process.env.EMX_DIAGNOSTIC = prior
  })
  for (const enabled of ['0', '1']) {
    process.env.EMX_DIAGNOSTIC = enabled
    for (const success of [true, false]) {
      let calls = 0
      const task = warmIndex((start, ctrl) => {
        ctrl.checkScope(binding, proof)
        calls++
        if (calls === 2 && success) return reply(ready)
        const a = reply({ ...ready, card: 'failed', R: 'failed' },
          { R: 'index_busy', card: calls === 1 ? 'index_busy' : '/private/model/text' })
        a.response.indexStages = { R: 'index_open', card: calls === 1 ? 'index_read' : '/private/project/path' }
        return a
      }, true, options)
      const result = await task.catch(error => error)
      assert.equal(calls, 2)
      assert.equal(result.diagnostic.route, success ? 'ready' : 'error')
      assert(!JSON.stringify(result.diagnostic).includes('/private'))
      const evidence = result.diagnostic.indexEvidence
      if (enabled !== '1') { assert.equal(evidence, undefined); continue }
      assert.equal(evidence.length, success ? 1 : 2)
      assert.deepEqual(evidence[0], { attempt: 1, polls: 0, failed: [
        { key: 'R', reason: 'index_busy', stage: 'index_open' },
        { key: 'card', reason: 'index_busy', stage: 'index_read' },
      ] })
      if (!success) assert.deepEqual(evidence[1].failed[1],
        { key: 'card', reason: 'index_failed', stage: 'unknown' })
    }
  }
})

test('sustained contention is bounded and project moves always stop a retry', async () => {
  for (const move of [true, false]) {
    let calls = 0
    await assert.rejects(warmIndex((start, ctrl) => {
      calls++
      ctrl.checkScope(move && calls > 1 ? { ...binding, libraryPath: '/other' } : binding, proof)
      return reply({ ...ready, R: 'failed' }, { R: 'index_busy' })
    }, true, options), err => err.message === (move ? 'scope_mismatch' : 'index_busy') &&
      err.diagnostic.retries.length === (move ? 1 : 3))
    assert.equal(calls, move ? 2 : 4)
  }
})

test('direct R and W worker failures preserve one bounded observation per attempt only on request', async t => {
  const prior = process.env.EMX_DIAGNOSTIC
  t.after(() => {
    if (prior === undefined) delete process.env.EMX_DIAGNOSTIC
    else process.env.EMX_DIAGNOSTIC = prior
  })
  for (const enabled of ['0', '1']) for (const [slot, key] of [['R', 'R'], ['W', 'card'], ['W', 'minutes']]) {
    process.env.EMX_DIAGNOSTIC = enabled
    let calls = 0
    const result = await recover(slot, control => {
      control.checkScope(binding, proof)
      calls++
      if (calls === 1) throw Error('snapshot_changed')
      if (calls === 2) {
        for (const stage of ['index_write', '/private/name']) control.indexFailure(0,
          { [key]: 'failed' }, { [key]: 'index_busy' }, { [key]: stage })
        throw Error('index_busy')
      }
      return { diagnostic: { route: 'model' } }
    }, options)
    assert.equal(calls, 3)
    assert.deepEqual(result.diagnostic.retries, ['snapshot_changed', 'index_busy'])
    assert.deepEqual(result.diagnostic.indexEvidence, enabled === '0' ? undefined : [{
      attempt: 2, polls: 0, failed: [{ key, stage: 'index_write', reason: 'index_busy' }],
    }])
  }
})
