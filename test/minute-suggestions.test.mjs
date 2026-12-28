// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepare } from '../engine/generation.mjs'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { validateSuggestions } from '../hosts/advisory.mjs'
import { decide } from '../policies/resident.mjs'

const at = '2026-02-06T00:00:00.000Z'
const workspaceId = 'workspace:example'
const head = 'a'.repeat(64)
const request = { slot: 'W', kind: 'minutes', at, limit: 3 }
const clause = (name, title, text) => ({ id: 'minutes:' + name, title, decisions: [text] })
const transport = clause('transfer', 'Transport record 9', 'Record the transfer number 9')
const weather = { id: 'minutes:weather', title: 'Weather stations 0', decisions: [
  { number: 118, text: 'Station 117 samples regional rainfall using rain gauge 2002.' },
  { number: 200, text: 'Station 199 samples regional rainfall using rain gauge 3396.' },
] }
const refs = ['minutes:transfer#D1', 'minutes:weather#D118', 'minutes:weather#D200']

async function review(minutes, query, scores, overrides = {}) {
  const view = projectKnowledge({ workspaceId, head, at, minutes })
  const header = { workspaceId, headEventHash: head, perPromptBytes: 1600 }
  const generation = prepare({ workspaceId, projectId: null, pool: view.candidates, header }, () => true)
  const runtime = { async projected(slot, scope, pool) {
    assert.equal(slot, 'W')
    assert.equal(pool.length, scores.length)
    const ranked = pool.map(({ ref, revision }, i) => ({ ref, revision, score: scores[i] }))
    return { ranked, abstain: false, reason_code: 'RANKED', ...overrides }
  } }
  const { response, trace } = await decide(generation, runtime, { ...request, query })
  assert.equal(response.headEventHash, head)
  assert.deepEqual(trace.model.selected, response.suggestions)
  assert.deepEqual(trace.model.ranked.map(hit => hit.score), scores)
  validateSuggestions(response, query.split('\n').length)
  return response
}

test('accepted minutes ranking is not blanket support for the second and third decisions', async () => {
  const draft = 'Transport record audit'
  const scores = [6.10867, 5.71365, 5.46907]
  for (const overrides of [{}, { matched_refs: [refs[0]] }]) {
    const result = await review([transport, weather], draft, scores, overrides)
    assert.deepEqual(result.suggestions, [refs[0]])
    assert.equal(result.relations[0].relation, 'coexist')
  }
  for (const overrides of [{ abstain: true }, { matched_refs: [] }, { matched_refs: ['minutes:foreign#D1'] }]) {
    const result = await review([transport, weather], draft, scores, overrides)
    assert.deepEqual(result.suggestions, [])
    assert.deepEqual(result.relations, [])
  }
  const reversed = await review([weather, transport], draft, scores)
  assert.deepEqual(reversed.suggestions, [refs[0]])
  const sharedTitle = await review([transport, { ...weather, title: transport.title }], draft, scores)
  assert.deepEqual(sharedTitle.suggestions, [refs[0]])
})

test('a non-abstaining worker can still have no related decision', async () => {
  const result = await review([transport, weather], 'Shellfish harvesting quota for the lagoon',
    [4.83441, 4.32563, 3.20147], { abstain_probability: 0.42476118196577634, threshold: 0.425 })
  assert.deepEqual(result.suggestions, [])
  const common = await review([transport, weather], 'The number for the project', [9, 9, 9])
  assert.deepEqual(common.suggestions, [])
})

test('two and three supported decisions retain order, provenance and per-line classification', async () => {
  const first = { ...clause('origin', 'Invoice controls', 'Sign the delivery manifest.'), projectId: 'project:another' }
  const last = clause('review', 'Dock controls', 'Verify the container seal.')
  const other = clause('unrelated', 'Weather stations', 'Measure hourly rainfall.')
  const more = clause('clearance', 'Customs', 'Keep the original receipt.')
  const draft = [first, last, more].map(m => m.decisions[0]).join('\n')
  const pair = await review([first, other, last, more], draft, [10, 9.999, 3, 2])
  assert.deepEqual(pair.suggestions, ['minutes:origin#D1', 'minutes:review#D1'])
  assert.deepEqual(pair.relations.map(r => r.projectIds), [['project:another'], []])
  assert.deepEqual(pair.relations.map(r => r.coveredLines), [[0], [1]])
  const triple = await review([more, last, first], draft, [12, 7, 3])
  assert.deepEqual(triple.suggestions, ['minutes:clearance#D1', 'minutes:review#D1', 'minutes:origin#D1'])
  assert.deepEqual(triple.relations.map(r => r.relation), ['supplement', 'supplement', 'supplement'])
  assert.deepEqual(triple.relations.map(r => r.coveredLines), [[2], [1], [0]])
  for (const [query, relation] of [['Verify the container seal.', 'duplicate'],
    ['Do not verify the container seal.', 'conflict'], ['Photograph the container seal.', 'coexist']]) {
    const item = await review([first, other, last], query, [8, 6, 5])
    assert.deepEqual(item.suggestions, ['minutes:review#D1'])
    assert.equal(item.relations[0].relation, relation)
  }
})

test('cross-script recovery preserves one distinct answer and rejects ties, weak alternatives and abstention', async () => {
  const lease = clause('deposit', '押金', '交钥匙后七日内退还租赁押金。')
  const other = clause('bus', '公共汽车', '公交车每十分钟发车一次。')
  const draft = 'When can the rental deposit be refunded?'
  const positive = await review([lease, other, transport], draft, [7, 5, 3])
  assert.deepEqual(positive.suggestions, ['minutes:deposit#D1'])
  const runnerUp = await review([transport, lease, other], draft, [7, 6, 3])
  assert.deepEqual(runnerUp.suggestions, ['minutes:deposit#D1'])
  const paraphrase = await review([lease, other], '退还押金的时间', [7, 7])
  assert.deepEqual(paraphrase.suggestions, ['minutes:deposit#D1'])
  const tie = await review([lease, other, transport], draft, [6, 6, 4])
  assert.deepEqual(tie.suggestions, [])
  const weak = await review([transport, lease, other], draft, [8, 3, 2])
  assert.deepEqual(weak.suggestions, [])
  const silent = await review([lease, other, transport], draft, [7, 5, 3], { abstain: true })
  assert.deepEqual(silent.suggestions, [])
})
