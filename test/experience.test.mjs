// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reviewExperience } from '../hosts/experience.mjs'

const topic = { id:'1', type:'topic', text:'Unauthenticated transfer' }
const failure = { id:'2', type:'error', task:'sync', text:'Login dialog blocked the sync.' }
const method = { id:'3', type:'success', task:'sync', method:'Use the session switch.', text:'Completed without a dialog.' }
const assumption = { id:'4', type:'inference', text:'This may work on every platform.' }
const input = { events:[topic, failure, method, assumption] }
const prior = { ref:'knowledge:first', revision:'1', relation:'supplement', coveredLines:[0, 1] }
const reply = (...relations) => ({
  response:{ headEventHash:'current', suggestions:relations.map(r => r.ref), relations },
  diagnostic:{ slot:'W', route:'model', head:'current' },
})

test('only the reviewed delta is proposed, with the observed failure and assumptions separate', async () => {
  const result = await reviewExperience(input, query => {
    assert.equal(query, [topic.text, method.method, method.text].join('\n'))
    return reply(prior)
  })
  assert.equal(result.status, 'draft')
  assert.equal(result.draft.supplements, prior.ref)
  assert.equal(result.draft.body, method.text)
  assert.deepEqual(result.draft.facts, [failure.text, method.method, method.text])
  assert.deepEqual(result.draft.inferences, [assumption.text])
  assert.deepEqual(result.draft.evidence, input.events)
  assert.deepEqual(result.advice.relations, [prior])
})

test('decisions to defer or abstain cannot be mistaken for new drafts', async () => {
  for (const [relations, status, reason] of [
    [[{ ...prior, relation:'duplicate' }], 'silent', 'duplicate'],
    [[{ ...prior, coveredLines:[1, 2] }], 'silent', 'duplicate'],
    [[{ ...prior, relation:'conflict' }], 'deferred', 'conflict'],
    [[prior, { ...prior, ref:'knowledge:second' }], 'deferred', 'ambiguous_supplement'],
  ]) {
    const result = await reviewExperience(input, () => reply(...relations))
    assert.equal(result.status, status)
    assert.equal(result.reason, reason)
    assert(!result.draft)
  }
  const coexist = await reviewExperience(input, () => reply({ ...prior, relation:'coexist' }))
  assert.equal(coexist.draft.body, method.method + '\n' + method.text)
  assert(!coexist.draft.supplements)
})

test('reject unbound, out of order and malformed W results before using the delta', async () => {
  for (const modify of [
    r => { r.diagnostic.head = 'other' },
    r => { r.diagnostic.route = 'rules' },
    r => { r.response.governanceReview = { reasonCode:'GOVERNANCE_INCOMPLETE' } },
    r => { r.response.suggestions = ['knowledge:other'] },
    r => { r.response.suggestions[0] = r.response.relations[0].ref = 'minutes:other#D1' },
    r => { r.response.suggestions.push(prior.ref) },
    r => { r.response.relations = [] },
    r => { r.response.relations[0].revision = '' },
    r => { r.response.relations[0].relation = 'replace' },
    ...[null, [2, 1], [-1], [1, 1], [3], [0.5]].map(lines => r => { r.response.relations[0].coveredLines = lines }),
  ]) {
    const response = reply({ ...prior })
    modify(response)
    await assert.rejects(reviewExperience(input, () => response), /invalid_advice/)
  }
})

test('a correction, a new failure or a new topic must not reissue a previous recovery', async () => {
  for (const event of [{ ...failure, id:'later' }, { ...topic, id:'next' },
    { type:'correction', id:'correction', text:'The batch completed in the wrong environment.' }]) {
    const result = await reviewExperience({ events:[...input.events, event] }, assert.fail)
    assert.equal(result.status, 'silent')
  }
})

test('a method preserves significant spaces and cannot add unbound lines to the W query', async () => {
  const command = "Lookup --label 'blue  folder'"
  const single = await reviewExperience({ events:[topic, failure, { ...method, method:command }] }, query => {
    assert.equal(query.split('\n')[1], command)
    return reply()
  })
  assert(single.draft.body.includes(command))
  const multiline = { ...method, method:command + '\nincorrect extra statement' }
  const invalid = await reviewExperience({ events:[topic, failure, multiline] }, assert.fail)
  assert.equal(invalid.status, 'silent')
})

test('corrections for different tasks do not form a shared claim', async () => {
  const first = { type:'correction', id:'a', task:'sync', text:'Use batch mode.' }
  const next = { type:'correction', id:'b', task:'report', text:'Use preview mode.' }
  const result = await reviewExperience({ events:[topic, first, next] }, assert.fail)
  assert.equal(result.status, 'silent')
})
