// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepare } from '../engine/generation.mjs'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { draftMatches } from '../eval/draft-rules.mjs'
import { recover, safeReason } from '../hosts/recovery.mjs'
import { draftSuggestions, forAdvice } from '../policies/advice.mjs'
import { decide } from '../policies/resident.mjs'

const workspaceId = 'workspace:demo'
const at = '2026-01-15T00:00:00Z'
const head = 'a'.repeat(64)
const subject = 'Relay CLI noninteractive authentication'
const method = 'Use the global option --auth adc.'
const source = { id: 'knowledge:adc', subject, summary: method, kind: 'guide', projectId: 'project:origin',
  scope: 'project', revision: 4 }
const generic = { id: 'knowledge:retry', subject: 'Recover a stalled transfer', scope: 'workspace',
  projectId: null, summary: 'Check the last committed chunk.' }
const view = projectKnowledge({ workspaceId, head, at,
  cards: [source, generic, { ...source, id: 'knowledge:stale', freshnessState: 'stale' },
    { ...source, id: 'knowledge:hidden', scope: 'user' }],
  minutes: [{ id: 'minutes:prior', projectId: 'project:origin', decisions: ['Prior mode', 'Keep the backup.'] },
    { id: 'minutes:next', projectId: 'project:other', decisions: ['New mode'],
      declarations: { withdraws: ['minutes:prior#D1'] } }],
})
const generation = (projectId, valid = () => true) => prepare({ workspaceId, projectId, pool: view.candidates,
  header: { workspaceId, headEventHash: head, perPromptBytes: 1600 } }, valid)
const pool = forAdvice(generation('project:other'), 'card')

test('project, generic and unregistered drafts see only current same-library records of the requested kind', () => {
  for (const target of ['project:origin', 'project:other', null]) {
    const gen = generation(target)
    assert.deepEqual(forAdvice(gen, 'card').map(row => row.ref), [source.id, generic.id])
    assert.deepEqual(forAdvice(gen, 'minutes').map(row => row.ref), ['minutes:prior#D2', 'minutes:next#D1'])
    const genericLink = draftMatches(forAdvice(gen, 'card'), generic.summary).relations[0]
    assert.equal(genericLink.ref, generic.id)
    assert.deepEqual(genericLink.projectIds, [])
  }
  assert.throws(() => forAdvice({ workspaceId: 'workspace:foreign', eligible: pool }, 'card'),
    /knowledge_workspace_mismatch/)
})

test('one immutable library generation can reuse a prepared writer across verified target headers', () => {
  const current = { ...generation('project:origin'), indexScope: workspaceId }
  const other = { ...current, projectId: 'project:other' }
  assert.equal(forAdvice(current, 'card'), forAdvice(other, 'card'))
  assert.notEqual(forAdvice(current, 'card'), forAdvice(other, 'minutes'))
  assert.throws(() => forAdvice({ ...other, workspaceId: 'workspace:foreign' }, 'card'),
    /knowledge_workspace_mismatch/)
  const replacement = { ...generation('project:other'), indexScope: workspaceId }
  assert.notEqual(forAdvice(current, 'card'), forAdvice(replacement, 'card'))
})

test('technical additions retain new lines, exact statements deduplicate and contrary advice never merges', () => {
  const query = subject + '\r\n' + method + '\r\n\r\nVerify the active listing.'
  const result = draftSuggestions(pool, query, [source.id])
  assert.deepEqual(result, { suggestions: [source.id], relations: [
    { ref: source.id, revision: '4', projectIds: ['project:origin'], relation: 'supplement', coveredLines: [0, 1] },
  ] })
  assert.ok(!JSON.stringify(result).includes('auth'))
  const classify = input => draftSuggestions(pool, input, [source.id]).relations[0].relation
  assert.equal(classify(subject + '\nUse the global option --auth=adc'), 'duplicate')
  assert.equal(classify(subject), 'coexist')
  assert.equal(classify('Relay CLI: --auth adc sessions'), 'supplement')
  assert.equal(classify('Other tool --auth adc sessions'), 'coexist')
  assert.equal(classify(subject + '\nDo not use the global option --auth adc.'), 'conflict')
  assert.equal(classify(subject + '\nUse the global option --auth oauth.'), 'conflict')
  assert.equal(classify('Use the global option --auth=oauth.'), 'conflict')
  assert.equal(classify('Another CLI for transfers --auth adc'), 'coexist')
  assert.equal(classify('ADC converter calibration for a relay circuit'), 'coexist')
  const restricted = [{ ...pool[0], conditions: ['one historical trial only'] }]
  assert.equal(draftSuggestions(restricted, method, [source.id]).relations[0].relation, 'coexist')
  const titleOnly = [{ ...pool[0], text: subject }]
  assert.equal(draftSuggestions(titleOnly, subject, [source.id]).relations[0].relation, 'coexist')
})

test('decision relations stay advisory and keep the original current revision', () => {
  const minutes = forAdvice(generation(null), 'minutes')
  const ref = 'minutes:prior#D2'
  const match = query => draftSuggestions(minutes, query, [ref]).relations[0]
  assert.equal(match('Keep the backup').relation, 'duplicate')
  assert.equal(match('Never keep the backup').relation, 'conflict')
  assert.equal(match('Keep the backup').revision, view.byRef.get(ref).revision)
  const local = [{ ...minutes[0], text: '允许重用隔离索引。' }]
  assert.equal(draftSuggestions(local, '禁止重用隔离索引。', [ref]).relations[0].relation, 'conflict')
  for (const rejected of [['minutes:prior#D1'], [ref, ref], [source.id], ['a','b','c','d']])
    assert.throws(() => draftSuggestions(minutes, 'Test', rejected), /invalid_advice/)
})

test('identical outcome text under another subject cannot suppress a new draft', () => {
  const outcome = 'The active listing was returned.'
  const other = [{ ...pool[0], text: pool[0].text + '\n' + outcome }]
  const result = draftSuggestions(other, 'Spectrometer troubleshooting\n' + outcome, [source.id])
  assert.equal(result.relations[0].relation, 'coexist')
  assert.deepEqual(result.relations[0].coveredLines, [])
})

test('opposite instructions about the same flag value are a conflict even with changed wording', () => {
  const classify = line => draftSuggestions(pool, subject + '\n' + line, [source.id]).relations[0].relation
  assert.equal(classify('Avoid using --auth adc.'), 'conflict')
  assert.equal(classify('Avoid --auth oauth.'), 'coexist')
})

test('resident W keeps the support and abstention gates and discards a raced head after inference', async () => {
  const request = { slot: 'W', kind: 'card', at, query: subject + '\nRelay CLI --auth adc sessions' }
  const predict = (abstain, matched) => ({ projected: async (slot, scope, available) => {
    assert.equal(slot, 'W')
    assert.deepEqual(available.map(row => row.ref), [source.id, generic.id])
    return { ranked: available.map(row => ({ ref: row.ref, score: 1 })), abstain, matched_refs: matched }
  } })
  const supported = await decide(generation(null), predict(false, [source.id]), request)
  assert.deepEqual(supported.response.suggestions, [source.id])
  assert.equal(supported.response.relations[0].relation, 'supplement')
  assert.equal(supported.response.headEventHash, head)
  for (const runtime of [predict(true, [source.id]), predict(false, [])]) {
    const result = await decide(generation('project:other'), runtime, request)
    assert.deepEqual(result.response.suggestions, [])
    assert.deepEqual(result.response.relations, [])
  }
  let valid = true
  const changed = { async projected(...args) {
    valid = false
    return predict(false, [source.id]).projected(...args)
  } }
  await assert.rejects(decide(generation(null, () => valid), changed, request), /snapshot_changed/)
})

test('retries preserve unregistered directory, binding type and original library', async () => {
  const unregistered = { via: 'single-library', libraryId: workspaceId, libraryPath: '/lib',
    cwd: '/client', entry: { projectId: null, projectPath: null } }
  const noProject = { ...unregistered, via: 'project-path', entry: { projectId: null, projectPath: '/client' } }
  async function retry(first, next) {
    let attempts = 0
    return recover('W', ({ checkScope }) => {
      checkScope(attempts ? next : first, { user: '/user' })
      if (!attempts++) throw Error('snapshot_changed')
      return { diagnostic: { route: 'model' } }
    }, { pause() {} })
  }
  for (const binding of [unregistered, noProject]) {
    const result = await retry(binding, binding)
    assert.equal(result.diagnostic.attempts, 2)
    assert.deepEqual(result.diagnostic.retries, ['snapshot_changed'])
  }
  for (const next of [noProject, { ...unregistered, cwd: '/changed' }, { ...unregistered, libraryId: 'foreign' },
    { ...unregistered, entry: { projectId: 'project:borrowed', projectPath: null } },
    { ...unregistered, cwd: undefined }, { ...unregistered, cwd: 'relative' }])
    await assert.rejects(retry(unregistered, next), /scope_mismatch/)
  for (const reason of ['LIBRARY_AMBIGUOUS', 'LIBRARY_NOT_REGISTERED', 'USER_DISABLED', 'LIBRARY_REGISTRY_MISMATCH',
    'unsupported_reference', 'invalid_readback', 'governance_incomplete'])
    assert.equal(safeReason(Error(reason)), reason)
})
