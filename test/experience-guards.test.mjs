// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewExperience } from '../hosts/experience.mjs'

const topic = { id:'topic', type:'topic', text:'Identify the current trial controller.' }
const first = { id:'first', type:'correction', text:'The archived controller belongs to another trial.' }
const second = { id:'second', type:'correction', text:'Current allocation evidence determines who owns the trial.' }
const auth = { id:'auth', type:'topic', text:'Noninteractive session discovery.' }
const failure = { id:'login', type:'error', task:'list', text:'Discovery waited for login.' }
const success = { id:'listing', type:'success', task:'list', method:'Use the global ADC option.',
  text:'The active listing was returned without interaction.' }
const verified = { ...success, type:'verified' }
const head = 'a'.repeat(64)

async function silent(input) {
  let calls = 0
  const result = await reviewExperience(input, async () => { calls++ })
  assert.equal(calls, 0)
  assert.equal(result.status, 'silent')
  assert.ok(!result.draft)
}

for (const [name, events] of Object.entries({
  'unresolved failure':[auth, failure],
  'success before failure':[auth, success, failure],
  'different tasks':[auth, failure, { ...success, task:'upload' }],
  'topic change during recovery':[auth, failure, topic, success],
  'topic change between corrections':[topic, first, auth, second],
  'same correction twice':[topic, first, first],
  'duplicate text with fresh ID':[topic, first, { ...first, id:'retry' }],
  'contradictory reuse of an ID':[topic, first, { ...second, id:first.id }],
  'missing evidence ID':[topic, first, { ...second, id:'' }],
  'empty observation':[auth, failure, { ...success, text:'  ' }],
  'missing recovery method':[auth, failure, { ...success, method:undefined }],
  'unidentified task':[auth, { ...verified, task:'' }],
})) test(name + ' stays silent before W', () => silent({ events }))

for (const [name, events] of Object.entries({
  corrections:[topic, first, second],
  recovery:[auth, failure, success],
  verification:[auth, verified],
})) test(name + ' produces only a reviewable draft and respects rejection and replay', async () => {
  const before = structuredClone(events)
  let reviews = 0
  const write = () => assert.fail('advice must never authorize a write')
  const result = await reviewExperience({ events, autoWrite:true, write }, async () => {
    reviews++
    return { response:{ headEventHash:head, suggestions:[] }, diagnostic:{ route:'model', slot:'W', head } }
  })
  assert.equal(reviews, 1)
  assert.equal(result.status, 'draft')
  assert.equal(result.advice.headEventHash, head)
  assert.deepEqual(events, before)
  const { key, evidence, facts, inferences } = result.draft
  assert.ok(typeof key === 'string' && key.trim())
  assert.ok(Array.isArray(inferences))
  for (const event of events.slice(1)) {
    assert.ok(evidence.some(item => item.id === event.id && item.text === event.text))
    assert.ok(facts.some(fact => fact.includes(event.text)))
    assert.ok(!inferences.includes(event.text))
  }
  await silent({ events, rejected:[key] })
  await silent({ events:[...events, events.at(-1)], seen:[key] })
  await silent({ events:events.map(event => ({ ...event, id:'new-' + event.id })), rejected:[key] })
})

test('a failed W call cannot be reported as successful capture', async () => {
  const error = new Error('synthetic advisory outage')
  await assert.rejects(reviewExperience({ events:[auth, verified] }, async () => { throw error }), error)
})

test('an unfinished W index defers review without a write', async () => {
  const result = await reviewExperience({ events:[auth, verified] }, async () => ({
    response:{ headEventHash:head, suggestions:[], fallback:'index_building' },
    diagnostic:{ route:'deferred', slot:'W', head },
  }))
  assert.equal(result.status, 'deferred')
})

test('an inference cannot enter W input or published draft text as a verified result', async () => {
  const guess = { id:'guess', type:'inference', text:'All future sessions will succeed.' }
  const events = [auth, failure, { ...success, envelope:'synthetic host-only field' }, guess]
  let query
  const { draft } = await reviewExperience({ events }, async value => {
    query = value
    return { response:{ headEventHash:head, suggestions:[] }, diagnostic:{ slot:'W', route:'model', head } }
  })
  assert.deepEqual(draft.inferences, [guess.text])
  assert.ok(!draft.facts.includes(guess.text))
  assert.ok(query.includes(success.method))
  for (const text of [query, draft.body]) {
    assert.ok(!text.includes(guess.text))
    assert.ok(!text.includes(events[2].envelope))
  }
})

test('advisory evidence from a different head cannot validate a draft', async () => {
  await assert.rejects(reviewExperience({ events:[auth, verified] }, async () => ({
    response:{ headEventHash:head, suggestions:[] },
    diagnostic:{ route:'model', slot:'W', head:'b'.repeat(64) },
  })), /invalid_advice/)
})
