// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRechecker } from '../hosts/recheck.mjs'

const hit = { context: ['A lab note'], headEventHash: 'a'.repeat(64) }
function fixture() {
  const queries = []
  const check = createRechecker({ search: async ({ query }) => {
    queries.push(query)
    return hit
  } })
  return { queries, check }
}

function event(turn, type, text, session = 'studio') {
  return { turn, type, text, session }
}

async function muted(promise) {
  const reply = await promise
  assert.equal(reply.action, 'silent')
  assert.equal(reply.attempted, false)
  assert.ok(reply.reason)
}

test('a short continuation and repeated evidence cannot loop back into retrieval', async () => {
  const { check, queries } = fixture()
  await muted(check(event(1, 'topic', 'Copper spectrometer calibration')))
  const text = 'Calibration table has an invalid header.'
  const reply = await check(event(2, 'error', text))
  assert.equal(reply.action, 'recall')
  assert.deepEqual(reply.recall.context, hit.context)
  await muted(check(event(3, 'followup', 'And now?')))
  await muted(check(event(4, 'error', text)))
  assert.equal(queries.length, 1)
  assert.match(queries[0], /spectrometer/iu)
  assert.match(queries[0], /invalid header/iu)
})

test('corrections and successful results use only the active session and topic', async () => {
  const { check, queries } = fixture()
  await muted(check(event(1, 'topic', 'Redwood transfer archive')))
  await muted(check(event(1, 'topic', 'Quartz lens alignment', 'other')))
  await check(event(2, 'correction', 'North managed only the earlier batch.'))
  await check(event(2, 'error', 'Unexpected device orientation.', 'other'))
  await check(event(3, 'correction', 'Confirm the new controller separately.'))
  await muted(check(event(4, 'topic', 'Topaz thermal stability')))
  await check(event(5, 'result', 'Thermal reading has stabilized.'))
  assert.equal(queries.length, 4)
  assert.match(queries[0], /redwood/iu)
  assert.doesNotMatch(queries[0], /quartz/iu)
  assert.match(queries[1], /quartz/iu)
  assert.doesNotMatch(queries[1], /redwood|north/iu)
  assert.match(queries[2], /controller/iu)
  assert.match(queries[3], /topaz/iu)
  assert.doesNotMatch(queries[3], /north|redwood|controller|quartz/iu)
})

test('timeout aborts the pending search without generating a new event', { timeout: 2000 }, async () => {
  let signal
  let calls = 0
  const check = createRechecker({ timeoutMs: 10, search: async request => {
    calls++
    signal = request.signal
    return new Promise(() => {})
  } })
  const reply = await check(event(1, 'error', 'Lab sampler failed.'))
  assert.equal(reply.action, 'silent')
  assert.equal(reply.attempted, true)
  assert.ok(signal.aborted)
  await muted(check(event(2, 'followup', 'Again?')))
  assert.equal(calls, 1)
})

test('unrelated topic with no hits is silent and does not expose its text', async () => {
  const check = createRechecker({ search: async () => ({ ...hit, context: [] }) })
  const reply = await check(event(1, 'result', 'Glacier-marker-79'))
  assert.equal(reply.action, 'silent')
  assert.equal(reply.attempted, true)
  assert.doesNotMatch(JSON.stringify(reply), /Glacier-marker-79/iu)
})

test('same evidence in another task or session remains independently eligible', async () => {
  const { check, queries } = fixture()
  const text = 'Diagnostic table returned an empty sample.'
  await check({ ...event(1, 'error', text), task: 'first' })
  await check({ ...event(2, 'error', text), task: 'second' })
  await check({ ...event(1, 'error', text, 'parallel'), task: 'second' })
  assert.equal(queries.length, 3)
})

test('search errors are contained and later successful evidence is still checked', async () => {
  let calls = 0
  const check = createRechecker({ search: async () => {
    if (++calls === 1) throw Error('private lab marker')
    return hit
  } })
  const failed = await check(event(1, 'error', 'Initial device check failed.'))
  assert.equal(failed.action, 'silent')
  assert.equal(failed.attempted, true)
  assert.doesNotMatch(JSON.stringify(failed), /private lab marker/u)
  assert.equal((await check(event(2, 'result', 'Device recovery completed.'))).action, 'recall')
  assert.equal(calls, 2)
})

test('a short follow-up with new evidence checks once and ignores its own recall', async () => {
  const { check, queries } = fixture()
  await muted(check(event(1, 'topic', 'Orchid light balance')))
  const evidence = { type: 'error', text: 'Blue sensor saturation.' }
  const reply = await check({ ...event(2, 'followup', 'Why?'), evidence })
  assert.equal(reply.advisory, true)
  assert.match(queries[0], /orchid/iu)
  assert.match(queries[0], /blue sensor/iu)
  await muted(check({ ...event(3, 'followup', 'Again?'), evidence }))
  await muted(check({ ...event(4, 'result', 'An unrelated note.'), source: 'recheck' }))
  assert.equal(queries.length, 1)
})

test('topic change cancels pending output and ending a session clears its clues', async () => {
  let pending
  const check = createRechecker({ search: async request => {
    if (!pending) {
      pending = request
      return new Promise(() => {})
    }
    assert.doesNotMatch(request.query, /optics|radar/iu)
    return hit
  } })
  await muted(check(event(1, 'topic', 'Optics')))
  const old = check(event(2, 'result', 'Sensor found.'))
  await muted(check(event(3, 'topic', 'Radar')))
  assert.equal((await old).action, 'silent')
  assert.ok(pending.signal.aborted)
  await muted(check(event(4, 'end', '')))
  assert.equal((await check(event(1, 'result', 'Sensor found.'))).action, 'recall')
})

test('a burst of distinct signals stops at the task budget and suppresses duplicate delivery', async () => {
  const { check, queries } = fixture()
  const replies = []
  for (let i = 1; i <= 12; i++) replies.push(await check(event(i, 'result', 'Sample number ' + i)))
  assert.equal(queries.length, 4)
  assert.equal(replies.filter(r => r.action === 'recall').length, 1)
  assert.equal(replies.at(-1).reason, 'task_limit')
})
