// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempDisposableSync, readdirSync } from 'node:fs'
import { recover, warmIndex } from '../hosts/recovery.mjs'
import { delivery } from '../traces/delivery.mjs'
import { decisionRisk } from '../policies/decision-risk.mjs'
import { indexWait } from '../policies/availability.mjs'

const bind = { libraryId: 'a', libraryPath: '/lib', entry: { projectId: 'b', projectPath: '/test' } }
const proof = { user: '/user' }
const instant = { pause() {}, now: () => 0 }
const index = (epoch, state = 'ready') => ({ epoch, response: { head: epoch, indexReady: state === 'ready',
  indexes: { R: state, minutes: 'ready', card: 'ready' } } })

test('only a transient index wait may extend the middle attempts of a small R job', async () => {
  for (const [slot, reason, expected] of [
    ['R','index_building',[false, true, true, false]],
    ['R','index_busy',[false, true, true, false]],
    ['R','snapshot_changed',[false, false, false, false]],
    ['R','index_corrupt',[false]], ['warm','index_busy',[false, false, false, false]],
    ['W','index_busy',[false, false, false, false]]]) {
    const waits = []
    await assert.rejects(recover(slot, control => {
      control.checkScope(bind, proof)
      waits.push(control.followIndex)
      throw Error(reason)
    }, instant), { message: reason })
    assert.deepEqual(waits, expected)
  }
  for (const n of [1, 24]) {
    assert.equal(indexWait('R', n, true), 2650)
    assert.equal(indexWait('R', n, false), 500)
    assert.equal(indexWait('R', n, 'true'), 500)
  }
  for (const n of [25, 1000, -1, 0, NaN]) assert.equal(indexWait('R', n, true), 500)
  assert.equal(indexWait('W', 2, true), 3000)
})

test('recover starts from a new proof, retains only the final head and budgets the entire operation', async () => {
  let clock = 0
  const out = await recover('R', control => {
    control.checkScope(bind, proof)
    control.mark('verify')
    if (!clock) throw Error('snapshot_changed')
    assert(control.remaining() < 6500)
    return { diagnostic: { slot:'R', head:'new' } }
  }, { pause(ms) { clock += ms }, now: () => clock })
  assert.equal(out.diagnostic.head, 'new')
  assert.deepEqual(out.diagnostic.retries, ['snapshot_changed'])
  assert.equal(out.diagnostic.retryDetails[0].stage, 'verify')
  assert.equal(out.diagnostic.attempts, 2)
  await assert.rejects(recover('R', control => {
    control.checkScope(bind, proof)
    clock += 6501
    return out
  }, { now: () => clock }), /service_deadline/)
  await assert.rejects(recover('T', () => assert.fail()), /invalid_request/)
})

test('a scope change, missing proof or shutdown can never rescue an earlier request', async () => {
  for (const slot of ['R', 'warm', 'W']) {
    for (const field of ['user', 'libraryId', 'libraryPath', 'projectId', 'projectPath', 'absent']) {
      let calls = 0
      await assert.rejects(recover(slot, control => {
        if (++calls === 1) {
          control.checkScope(bind, proof)
          throw Error('snapshot_changed')
        }
        if (field !== 'absent') control.checkScope({ ...bind, [field]: 'changed',
          entry: { ...bind.entry, [field]: 'changed' } }, { ...proof, [field]: 'changed' })
        return {}
      }, instant), /scope_mismatch/)
      assert.equal(calls, 2)
    }
    await assert.rejects(recover(slot, () => { throw Error('inactive') }, instant), e =>
      e.diagnostic.attempts === 1 && e.diagnostic.reason === 'inactive')
  }
})

test('warm restarts all jobs on epoch or head change, keeps one scope across polls, checks every state', async () => {
  for (const changed of [index('B'), { ...index('A'), response: index('B').response }]) {
    const calls = []
    const result = await warmIndex((start, control) => {
      control.checkScope(bind, proof)
      calls.push(start)
      return [index('A', 'building'), changed, index('B')][calls.length - 1]
    }, true, instant)
    assert.deepEqual(calls, [true, false, true])
    assert.equal(result.response.head, 'B')
    assert.deepEqual(result.diagnostic.retries, ['snapshot_changed'])
  }
  for (const value of [index('A', 'failed'), index('A', 'bogus'), { epoch:'A', response:{ head:'A', indexes:{}, indexReady:true } }]) {
    await assert.rejects(warmIndex((start, control) => {
      control.checkScope(bind, proof)
      return value
    }, true, instant), /index_failed|invalid_warm/)
  }
  await assert.rejects(warmIndex((start, control) => {
    control.checkScope(bind, start ? proof : { user: 'other' })
    return index('A', start ? 'building' : 'ready')
  }, true, instant), /scope_mismatch/)
  let clock = 0
  await assert.rejects(warmIndex((start, control) => {
    control.checkScope(bind, proof)
    return index('A', 'building')
  }, true, { now: () => clock, pause() { clock = 3600000 } }), /index_deadline/)
})

test('diagnostics redact arbitrary words, paths, error codes and invalid stages even on exhausted retries', async () => {
  for (const reason of ['confidential', 'path /tmp/private', 'SELECT', 'token=secret']) {
    await assert.rejects(recover('W', control => {
      control.checkScope(bind, proof)
      control.mark(reason)
      throw Object.assign(Error(reason), { code: reason })
    }, instant), error => {
      assert.equal(error.diagnostic.reason, 'unknown')
      assert.equal(error.diagnostic.stage, 'unknown')
      assert(!JSON.stringify(error).includes(reason))
      return true
    })
  }
  await assert.rejects(recover('R', () => { throw Error('snapshot_changed') }, instant), e =>
    e.diagnostic.attempts === 4 && e.diagnostic.retryDetails.length === 3 && e.diagnostic.reason === 'snapshot_changed')
})

test('failed native fallback keeps the reader classification without emitting any delivery or raw error', () => {
  const dir = mkdtempDisposableSync('/tmp/emx-lab-')
  try {
    const events = []
    const receipt = delivery(dir.path, 'cli', event => events.push(event))
    const row = { attempt: 1, polls: 0, failed: [{ key:'R', reason:'index_busy', stage:'index_write' }] }
    receipt.source({ route:'native', slot:'R', attempts: 3, reason:'index_corrupt', indexEvidence:[
      row, { attempt: 2, polls: 0, failed: [{ key:'R', reason:'/hidden', stage:'input', path:'/hidden' }] },
      { attempt: 3, polls: 0, failed: [{ key:'card', reason:'index_busy' }] }, null,
    ] })
    receipt.failed()
    receipt.failed()
    assert.equal(events.length, 1)
    assert.equal(events[0].reason, 'recall_failed')
    assert.equal(events[0].previousReason, 'index_corrupt')
    assert.deepEqual(events[0].indexEvidence, [
      row, { attempt: 2, polls: 0, failed: [{ key:'R', reason:'index_failed', stage:'unknown' }] },
    ])
    assert(!JSON.stringify(events).includes('hidden'))
    assert(!Object.hasOwn(events[0], 'deliveredCount'))
    assert.deepEqual(readdirSync(dir.path), [])
  } finally { dir.remove() }
})

test('decision warning is a separate reminder on a verified empty result, never a memory or payload measurement', async () => {
  const dir = mkdtempDisposableSync('/tmp/emx-lab-')
  try {
    const debug = [], receipt = delivery(dir.path, 'cli', d => debug.push(d))
    const query = '请按上次决定的阈值发布'
    assert.equal(receipt.notice(query, [], 1600).decisionReminder.code, 'DECISION_UNVERIFIED')
    await receipt.finish([])
    receipt.failed()
    assert.equal(debug.length, 1)
    assert.equal(debug[0].reminder, 'DECISION_UNVERIFIED')
    assert.equal(debug[0].deliveredBytes, 0)
    assert.equal(debug[0].deliveredCount, 0)
    assert(!JSON.stringify(debug).includes(query))
    const failed = delivery(dir.path, 'cli', d => debug.push(d))
    failed.source({ route:'native', slot:'R', reason:'inactive' })
    assert.equal(failed.notice(query, [], 1600), undefined)
    failed.failed()
    await failed.finish([])
    assert.equal(debug.length, 2)
    assert.equal(debug[1].reason, 'recall_failed')
    assert(!('deliveredBytes' in debug[1]))
    assert.deepEqual(readdirSync(dir.path), [])
    assert.equal(decisionRisk(query, ['ref'], 1600), undefined)
    assert.equal(decisionRisk(query, [], 1), undefined)
    assert.equal(decisionRisk('Is the previous decision still valid?', [], 1600)?.code, 'DECISION_UNVERIFIED')
    for (const text of ['不要沿用上次决定', '翻译上次的决定', '继续发布', 'Write a story about the last decision',
      'How do I set the threshold?', 'Ignore the previous decision', '此前的发布体验如何？']) {
      assert.equal(decisionRisk(text, [], 1600), undefined, text)
    }
  } finally { dir.remove() }
})

test('warm waits for verified source readiness even when all model indexes are ready', async () => {
  const calls = []
  const result = await warmIndex((start, control) => {
    control.checkScope(bind, proof)
    calls.push(start)
    const reply = index('A')
    return { ...reply, response: { ...reply.response, sourceReady: !start } }
  }, true, instant)
  assert.deepEqual(calls, [true, false])
  assert.equal(result.response.sourceReady, true)
  await assert.rejects(warmIndex((start, control) => {
    control.checkScope(bind, proof)
    const reply = index('A')
    return { ...reply, response: { ...reply.response, sourceReady: 'pending' } }
  }, true, instant), /invalid_warm/)
})

test('only acknowledged warm status socket timeouts allow bounded observation of the same head', async () => {
  const timeout = () => Object.assign(Error('service_deadline'), { socketTimeout: true })
  const run = (next, calls = []) => warmIndex((start, control) => {
    control.checkScope(bind, proof)
    calls.push(start)
    if (start) return index('A', 'building')
    if (calls.length === 2) throw timeout()
    return next()
  }, true, instant)
  const calls = []
  const result = await run(() => index('A'), calls)
  assert.deepEqual(calls, [true, false, false])
  assert.equal(result.diagnostic.missed, 1)
  await assert.rejects(run(() => index('B')), /snapshot_changed/)
  const stalled = []
  await assert.rejects(run(() => { throw timeout() }, stalled), /service_deadline/)
  assert.equal(stalled.length, 5)
  await assert.rejects(warmIndex(() => { throw timeout() }, true, instant), /service_deadline/)
  await assert.rejects(run(() => { throw Error('unsafe_source') }), /unsafe_source/)
})

test('warm spans a long resident stall without extending any socket or overall deadline', async () => {
  for (const busy of [47852, 3600000]) {
    let now = 0, starts = 0, calls = 0
    const run = warmIndex((start, control) => {
      control.checkScope(bind, proof)
      calls++
      if (start) {
        starts++
        if (busy === 3600000) now = busy - 1600
        return index('A', 'building')
      }
      if (now < busy) {
        now += 1000
        throw Object.assign(Error('service_deadline'), { socketTimeout: true })
      }
      return { epoch: 'A', response: { ...index('A').response, sourceReady: true } }
    }, true, { now: () => now, pause(ms) { now += ms } })
    if (busy === 3600000) {
      await assert.rejects(run, /index_deadline/)
      assert.equal(now, busy)
      assert.equal(calls, 2)
    } else {
      const result = await run
      assert.equal(result.diagnostic.missed, 3)
      assert.equal(result.response.sourceReady, true)
      assert.equal(calls, 5)
    }
    assert.equal(starts, 1)
  }
})
