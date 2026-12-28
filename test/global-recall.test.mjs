// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { createRecallIndex, nativeRecall, recallIndex } from '../engine/global-recall.mjs'
import { openLibrary, snapshot } from '../engine/library.mjs'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'

const workspaceId = 'workspace:lab'
const head = '1'.repeat(64)
const at = '2026-08-01T00:00:00Z'
const origin = 'project:source'
const other = 'project:viewer'
const source = 'knowledge:primary'
const peer = 'knowledge:peer'
const generic = 'knowledge:generic'
const projects = [{ id: origin, name: 'Orchard', aliases: ['果园'] }, { id: other, name: 'Observatory' }]
const current = { ref: source, revision: '12', kind: 'card', key: 'LINK-7', projectId: origin,
  title: 'Shared transport', text: 'Lynx-201 lunar relay', aliases: ['月面中继'],
  conditions: ['after the test'], types: ['event'], entityIds: ['tool:lynx'],
  relations: [{ type: 'linked', ref: peer }] }
const competing = { ref: 'knowledge:competitor', revision: '1', kind: 'card', key: current.key,
  projectId: other, title: current.title, text: 'Lynx-202 radio relay', types: ['fact'] }
const records = [
  current, competing,
  { ref: peer, revision: '3', projectId: other, kind: 'card', title: 'Uplink', text: 'Frequency 42' },
  { ref: generic, revision: '5', kind: 'card', title: '雨量换算', text: '毫米与英寸' },
  { ...current, ref: 'knowledge:yesterday', key: 'PAST', validUntil: at, successor: source },
  { ...current, ref: 'knowledge:cancelled', key: 'RETRACTED', withdrawn: true },
]
const view = projectKnowledge({ workspaceId, head, at, projects, records })

function header(projectId) {
  return { schemaVersion: 'tcrn.recall-candidates.v1', headEventHash: head, workspaceId, perPromptBytes: 1600,
    governanceReview: { reasonCode: 'NO_TARGETED_DECISIONS', references: [], targetProjectId: projectId },
    knowledgeReasonCode: 'KNOWLEDGE_LIST_READY', userKnowledgeReasonCode: 'KNOWLEDGE_LIST_READY' }
}
function generation(projectId, valid = () => true) {
  return prepare({ workspaceId, projectId, pool: view.candidates, header: header(projectId) }, valid)
}

test('classification and project context cannot remove a valid same-library match', () => {
  for (const mode of ['none', 'type', 'entity', 'hybrid']) {
    const index = createRecallIndex(view, mode)
    for (const projectId of [origin, other, null]) {
      const hit = index.search({ query: 'Lynx-201 radio relay', projectId, types: ['fact'], profile: true })
      assert.deepEqual(hit.refs, [source])
      assert.deepEqual(hit.recallCounts, { registered: 8, eligible: 6, ranked: 1, mandatory: 0, delivered: 1 })
      assert.equal(hit.references[0].revision, '12')
      assert.equal(hit.references[0].source.projectId, origin)
      assert.deepEqual(hit.references[0].conditions, current.conditions)
      assert.ok(hit.references[0].entityIds.includes('tool:lynx'))
      assert.ok(hit.references[0].relations.some(link => link.ref === peer))
      assert.equal(hit.timing.associationMs !== null, ['entity', 'hybrid'].includes(mode))
      assert.deepEqual(index.search({ query: '果园', projectId }).refs, [origin])
      assert.deepEqual(index.search({ query: '月面中继', projectId }).refs, [source])
      assert.deepEqual(index.search({ query: '毫米与英寸', projectId }).refs, [generic])
      const absent = index.search({ query: 'Lynx-999 radio relay', projectId })
      assert.equal(absent.reasonCode, 'RECALL_NO_STRONG_HIT')
      assert.equal(absent.recallCounts.delivered, 0)
      assert.deepEqual(index.search({ query: 'unfindable', types: ['event'], projectId }).refs, [])
    }
  }
})

test('project and type disambiguate equal names without creating a mandatory pin', () => {
  for (const rows of [records, records.toReversed()]) {
    const index = createRecallIndex(projectKnowledge({ workspaceId, head, at, projects, records: rows }))
    const a = index.search({ query: 'LINK-7', projectId: origin })
    assert.deepEqual(a.refs, [source, competing.ref])
    assert.equal(a.recallCounts.mandatory, 0)
    const b = index.search({ query: current.title, projectId: other })
    assert.deepEqual(b.refs, [competing.ref, source])
    const c = index.search({ query: current.title, types: ['event'] })
    assert.deepEqual(c.refs, [source, competing.ref])
    assert.deepEqual(index.search({ query: 'PAST' }).refs, [source])
    assert.deepEqual(index.search({ query: 'RETRACTED lunar relay' }).refs, [])
  }
})

test('one hop, multilingual lookup and semantic-only ranking use current verified revisions', () => {
  const index = createRecallIndex(view)
  for (const query of ['Lynx-201 关联的信道', 'Lynx-201 linked channel', 'Lynx-201 接続先']) {
    const result = index.search({ query })
    assert.deepEqual(result.refs, [peer, source])
    assert.equal(result.bytes, Buffer.byteLength(result.context.join('\n')))
    assert.deepEqual(index.search({ query, limit: 1 }).refs, [peer])
  }
  assert.deepEqual(index.search({ query: 'related Uplink' }).refs, [source, peer])
  const semantic = [{ ref: generic, revision: '5' }, { ref: generic, revision: '5' }]
  assert.deepEqual(index.search({ query: 'Rainfall conversion', semantic }).refs, [generic])
  assert.deepEqual(index.search({ query: '雨量换算', semanticOnly: true }).refs, [])
  assert.deepEqual(index.search({ query: '雨量换算', semanticOnly: true,
    semantic: [{ ref: source, revision: '12' }] }).refs, [source])
  for (const [ref, revision] of [[source, '11'], ['knowledge:cancelled', '12'], ['unknown', '1']]) {
    assert.throws(() => index.search({ query: 'relay', semantic: [{ ref, revision }] }), /unknown_ref_or_revision/)
  }
  assert.throws(() => createRecallIndex({ ...view, workspaceId: 'other' }), /scope_mismatch/)
})

test('full-library native degradation preserves governance, head and exact UTF-8 budget', () => {
  const query = 'Lynx-201'
  const gen = generation(null)
  const a = nativeRecall(gen, { query, host: 'cli' })
  const bytes = Buffer.byteLength(a.context.join('\n'))
  assert.equal(a.references[0].ref, source)
  assert.equal(a.headEventHash, head)
  gen.header.perPromptBytes = bytes
  assert.deepEqual(nativeRecall(gen, { query }).context, a.context)
  gen.header.perPromptBytes--
  assert.deepEqual(nativeRecall(gen, { query }).context, [])
  assert.equal(nativeRecall(gen, { query: source }).withheld, 'mandatory_over_budget')
  gen.header.governanceReview.references = [{ ref: 'minutes:x#D1' }]
  assert.throws(() => nativeRecall(gen, { query, host: 'codex' }), /targeted_review/)
  gen.header.governanceReview.reasonCode = 'GOVERNANCE_INCOMPLETE'
  assert.throws(() => nativeRecall(gen, { query, host: 'cli' }), /governance_incomplete/)
  let checks = 0
  assert.throws(() => nativeRecall(generation(null, () => ++checks === 1), { query }), /snapshot_changed/)
})

test('a resident sends the authoritative full pool to the model and fuses only accepted selections', async () => {
  const gen = generation(other)
  gen.indexScope = workspaceId
  const query = 'Lynx-201 linked channel'
  const runtime = { readPolicy: 'fusion', async projected(slot, scope, pool) {
    assert.equal(slot, 'R')
    assert.equal(scope, workspaceId)
    assert.equal(pool, gen.eligible)
    assert.ok(pool.some(row => row.ref === generic))
    assert.ok(pool.every(row => row.status === 'valid'))
    return { ranked: [{ ref: source, score: 1 }], reason_code: 'RANKED' }
  } }
  const req = { slot: 'R', query, at, limit: 4 }
  const model = await decide(gen, runtime, req)
  const native = nativeRecall(gen, req)
  assert.deepEqual(model.response.context, native.context)
  assert.deepEqual(model.response.references, native.references)
  assert.deepEqual(model.result.refs, [peer, source])
  assert.equal(model.response.recallCounts.ranked, 1)
  assert.equal(model.response.recallCounts.delivered, 2)
  assert.equal(recallIndex(gen), recallIndex({ ...gen, projectId: null }))
  assert.throws(() => recallIndex({ ...gen, workspaceId: 'unrelated' }), /scope_mismatch/)
  const silent = { projected: async () => ({ ranked: [], abstain: true, reason_code: 'ABSTAIN' }) }
  assert.deepEqual((await decide(gen, silent, req)).response.context, [])
})

test('live pages are read without project filtering, while role, user and source limits survive', async () => {
  for (const projectId of [origin, other, null]) {
    const cards = [
      { id: 'knowledge:shared', scope: 'project', projectId: origin, subject: 'Shared' },
      { id: 'knowledge:restricted', scope: 'role', projectId: origin, roleScopes: ['owner'], subject: 'Role' },
    ]
    const user = [{ ...cards[0], scope: 'user' }, { id: 'knowledge:private', scope: 'user', subject: 'Private' }]
    const bind = async () => ({ libraryId: workspaceId, libraryPath: '/fixture', entry: { projectId } })
    let changed = false
    const read = async (verb, args) => {
      assert.ok(!args.includes('--project-id'))
      const offset = Number(args[args.indexOf('--offset') + 1])
      const all = verb === 'knowledge-list' ? (args.includes('user') ? user : cards)
        : verb === 'project-list' ? projects : []
      return { workspaceId, headEventHash: changed && offset ? 'new' : head,
        reasonCode: 'KNOWLEDGE_LIST_READY', snapshot: 'stable', offset,
        records: all.slice(offset, offset + 1), total: all.length, truncated: offset + 1 < all.length }
    }
    const library = await openLibrary('/client', read, bind)
    const data = await snapshot(library, header(projectId), at)
    assert.equal(data.byRef.has('knowledge:restricted'), projectId === origin)
    assert.equal(data.byRef.has('knowledge:shared'), true)
    assert.equal(data.byRef.has('user/knowledge:shared'), false)
    assert.equal(data.byRef.has('user/knowledge:private'), true)
    assert.equal(data.byRef.has(other), true)
    changed = true
    await assert.rejects(snapshot(library, header(projectId), at), /snapshot_changed/)
  }
})

test('a unique entity can supply independent evidence without changing the worker abstention', async () => {
  const rows = [
    { ...current, entityIds: ['Radio-713'], key: 'DEVICE' },
    { ...competing, entityIds: ['Radio-714'], key: 'OTHER' },
    records[2],
  ]
  const make = records => prepare({ workspaceId, projectId: other, header: header(other),
    pool: projectKnowledge({ workspaceId, head, at, records }).candidates }, () => true)
  const gen = make(rows)
  const query = 'Radio-713 の情報'
  const request = { slot: 'R', query, limit: 3, at }
  const silent = { readPolicy: 'fusion', async projected() {
    return { ranked: [], abstain: true, reason_code: 'NO_TERM_SUPPORT' }
  } }
  const direct = await decide(gen, silent, request)
  assert.deepEqual(direct.result.refs, [source])
  assert.equal(direct.trace.model.selection, 'exact_entity')
  assert.equal(direct.trace.model.abstain, true)
  assert.equal(direct.trace.model.reason_code, 'NO_TERM_SUPPORT')
  assert.deepEqual(direct.trace.model.ranked, [])
  const link = await decide(gen, silent, { ...request, query: 'Radio-713 配套设施' })
  assert.deepEqual(link.result.refs, [peer, source])
  assert.equal(link.trace.model.selection, 'entity_link')
  const ambiguous = make([rows[0], { ...rows[1], entityIds: ['Radio-713'] }])
  for (const result of [
    await decide(ambiguous, silent, request),
    await decide(gen, silent, { ...request, query: 'Radio' }),
    await decide(gen, silent, { ...request, query: 'Radio-713 and Radio-714' }),
    await decide(gen, { ...silent, readPolicy: 'lora' }, request),
  ]) assert.deepEqual(result.result.refs, [])
  const wrong = { readPolicy: 'fusion', async projected() {
    return { ranked: [{ ref: competing.ref, score: 1 }], abstain: false, reason_code: 'RANKED' }
  } }
  const absent = await decide(gen, wrong, { ...request, query: 'Radio-715' })
  assert.deepEqual(absent.result.refs, [])
  assert.equal(absent.trace.model.selection, 'entity_not_found')
  assert.equal(absent.trace.model.ranked[0].ref, competing.ref)
})

test('distinct fields of one object share a name without merging independent records', () => {
  const minutes = [{ id:'minutes:one', projectId:origin, title:'Nightjar', decisions:[
    'object=Nightjar;field=berth;value=P6','object=Nightjar;field=colour;value=jade'] }]
  const search = rows => createRecallIndex(projectKnowledge({ workspaceId, head, at, minutes:rows }))
    .search({ query:'Nightjar berth', limit:8, budget:1600 })
  assert.equal(search(minutes).ambiguity, undefined)
  assert.equal(search([...minutes, { ...minutes[0], id:'minutes:two' }]).ambiguity, 'name_ambiguous')
  assert.equal(search([{ ...minutes[0], decisions:Array(2).fill(minutes[0].decisions[0]) }]).ambiguity, 'name_ambiguous')
})
