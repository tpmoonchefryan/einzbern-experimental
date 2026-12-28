// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { compileConstraints } from '../engine/delivery.mjs'
import { createRecallIndex, nativeRecall, recallIndex } from '../engine/global-recall.mjs'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { createReaderCache } from '../engine/reader-cache.mjs'

const workspaceId = 'workspace:changes'
const at = '2026-01-01T00:00:00.000Z'
const search = (gen, query) => nativeRecall(gen, { query, host: 'cli' }).references.map(row => row.ref)

function projection(records, version, time = at) {
  const head = String(version).padStart(64, '0')
  const { candidates: pool, expires } = projectKnowledge({ workspaceId, head, at: time, records })
  const header = { workspaceId, version, headEventHash: head, perPromptBytes: 1600,
    governanceReview: { targetProjectId: null, references: [], reasonCode: 'NO_TARGETED_DECISIONS' } }
  return { workspaceId, projectId: null, epoch: 'version-' + version, pool, expires, header }
}

function publish(cache, data, root = 'one') {
  return cache.lookup({ workspaceId, epoch: data.epoch, project: null, projection: data }, root)
}

// Use the independent full builder, including its plain Map/Set indexes,
// rather than comparing two cache hits or two incremental publications.
function compare(gen, queries) {
  const candidates = structuredClone(gen.pool)
  const full = createRecallIndex({ workspaceId, candidates })
  const hard = compileConstraints(candidates)
  for (const input of queries) {
    const request = typeof input === 'string' ? { query: input } : input
    const { query } = request
    assert.deepEqual(recallIndex(gen).search(request), full.search(request), query)
    assert.deepEqual(gen.constraints(query), hard(query), query)
    assert.deepEqual([...gen.constraints(query).links], [...hard(query).links], query)
  }
}

const first = { kind: 'tool', ref: 'tool:reader', key: 'KEY-OLD', revision: '1',
  title: 'oldmeasure', text: 'common', tags: ['priorword'], aliases: ['moonglow'],
  types: ['state'], entityIds: ['raven:21'], relations: [{ type: 'linked', ref: 'tool:left' }] }
const edited = { ...first, title: 'newmeasure', key: 'KEY-NEW', aliases: ['sunbeam'], tags: ['futureword'],
  types: ['fact'], entityIds: ['haze:35'], relations: [{ type: 'linked', ref: 'tool:right' }] }
const background = [
  { kind: 'tool', ref: 'tool:left', title: 'Westward' },
  { kind: 'tool', ref: 'tool:right', title: 'Eastward' },
  ...Array.from({ length: 80 }, (_, i) => ({ kind: 'tool', ref: 'tool:unit' + i, title: 'unit ' + i,
    text: 'common', types: ['fact'], entityIds: ['fleet:shared', 'fleet:member' + i] })),
]

test('one same-revision edit replaces postings before the first query and preserves the old index', async () => {
  const cache = createReaderCache()
  const seen = new Set()
  function send(row, version) {
    const data = projection([row, ...background], version)
    data.pool = data.pool.map(item => ({ ...item, get entityIds() {
      seen.add(item.ref)
      return item.entityIds
    } }))
    return publish(cache, data)
  }
  const old = send(first, 1)
  const oldIndex = recallIndex(old)
  assert.deepEqual(search(old, 'oldmeasure'), [first.ref])
  assert.equal(old.delta.indexMode, 'full')
  const gen = send(edited, 2)
  assert.equal(gen.delta.indexMode, 'incremental')
  assert.equal(gen.delta.indexedRows, 1)
  assert.equal(gen.delta.unindexedRows, 1)
  assert.equal(gen.delta.reused, background.length)
  assert.ok(gen.delta.publishMs >= gen.delta.reconcileMs + gen.delta.indexMs)
  for (let run = 0; run < 2; run++) {
    seen.clear()
    assert.deepEqual(search(gen, 'newmeasure'), [first.ref])
    assert.deepEqual([...seen], [first.ref])
  }
  assert.throws(() => search(old, 'oldmeasure'), /snapshot_changed/)
  await assert.rejects(old.readBatch([first.ref]), /snapshot_changed/)
  assert.deepEqual(oldIndex.search({ query: 'oldmeasure' }).refs, [first.ref])
  assert.deepEqual(oldIndex.search({ query: 'newmeasure' }).refs, [])
  assert.equal((await gen.readBatch([first.ref], { at })).records[0].record.name, edited.title)
  compare(gen, ['KEY-OLD', 'KEY-NEW', 'oldmeasure', 'newmeasure', 'moonglow', 'sunbeam', 'priorword',
    'futureword', 'raven:21', 'haze:35', 'related Westward', 'related Eastward', 'fleet:shared',
    { query: 'common', types: ['state'] }, { query: 'common', types: ['fact'] },
    { query: 'remote', semantic: [{ ref: first.ref, revision: '1' }], budget: 310 }])
})

test('addition, ambiguity, withdrawal, deletion, restoration and a moved root match full rebuilds', () => {
  const cache = createReaderCache()
  const rival = { ...first, ref: 'tool:rival', title: 'othermeasure' }
  const states = [[first], [first, rival], [first, { ...rival, withdrawn: true }], [first], [], [first]]
  for (const [i, rows] of states.entries()) {
    const gen = publish(cache, projection([...rows, ...background], i + 1))
    compare(gen, ['KEY-OLD', 'raven:21', 'oldmeasure', 'othermeasure', 'related Westward', 'common'])
    if (i === 1) assert.deepEqual(gen.constraints('KEY-OLD').pins, [])
    if (i === 2) {
      assert.equal(gen.delta.unindexedRows, 1)
      assert.equal(gen.delta.indexedRows, 0)
      assert.deepEqual(search(gen, 'raven:21'), [first.ref])
    }
    if (i === 3) assert.deepEqual(gen.constraints('KEY-OLD').pins, [first.ref])
  }
  const moved = publish(cache, projection([edited], 7), 'two')
  assert.equal(moved.delta.indexMode, 'full')
  assert.deepEqual(search(moved, 'oldmeasure'), [])
})

test('a time boundary under the same head retires old reads and exposes exactly the new body', async t => {
  const next = '2026-01-01T00:00:01.000Z'
  let now = Date.parse(at)
  t.mock.method(Date, 'now', () => now)
  const records = [{ ...first, validUntil: next }, { ...edited, ref: 'tool:next', validFrom: next }]
  const cache = createReaderCache()
  const old = publish(cache, projection(records, 1))
  assert.equal(old.expires, Date.parse(next) - 1)
  assert.deepEqual(search(old, 'newmeasure'), [])
  await old.readBatch([first.ref], { at })
  now = Date.parse(next)
  assert(!old.valid())
  assert.throws(() => publish(cache, projection(records, 1)), /snapshot_changed/)
  const gen = publish(cache, projection(records, 1, next))
  assert.equal(gen.delta.indexMode, 'incremental')
  assert.equal(gen.delta.indexedRows, 1)
  assert.equal(gen.delta.unindexedRows, 1)
  compare(gen, ['KEY-OLD', 'KEY-NEW', 'raven:21', 'haze:35'])
  assert.deepEqual(search(gen, 'oldmeasure'), [])
  await assert.rejects(gen.readBatch(['tool:next'], { at }), /snapshot_changed/)
  const answer = await gen.readBatch(['tool:next'], { at: next })
  const full = publish(createReaderCache(), projection(records, 1, next))
  assert.deepEqual(answer, await full.readBatch(['tool:next'], { at: next }))
  assert.equal(answer.records[0].record.name, edited.title)
})

test('missing and repaired transitive successors invalidate only their dependents, including whole minutes', () => {
  const cache = createReaderCache()
  const decision = (ref, key, successor) => ({ ref, key, successor, kind: 'minutes', revision: '1', text: key })
  const old = decision('minutes:early#D1', 'EARLY', 'minutes:mid#D1')
  const other = decision('minutes:early#D2', 'EARLY')
  const mid = decision('minutes:mid#D1', 'MID', 'minutes:late#D1')
  const late = decision('minutes:late#D1', 'LATE')
  const end = decision('minutes:end#D1', 'END')
  const work = { ref: 'work:gauge', kind: 'work', title: 'gauge', decidedIn: ['minutes:early'] }
  const note = { ref: 'knowledge:note', kind: 'card', title: 'note', decidedIn: [old.ref] }
  const queries = ['EARLY', 'EARLY#D1', old.ref, 'MID', work.ref, 'note', 'LATE', 'other']
  const cases = [[old, other, mid], [old, other, mid, late], [other, old, mid, late],
    [other, old, { ...mid, successor: end.ref }, late], [other, old, { ...mid, successor: end.ref }, late, end],
    [old, other, mid, late], [other, late], [old, mid, late]]
  for (const [i, rows] of cases.entries()) {
    const gen = publish(cache, projection([...rows, work, note], i + 1))
    compare(gen, queries)
    if (i === 0 || i === 3) assert.equal(nativeRecall(gen, { query: 'note' }).withheld, 'unresolved_successor')
    if (i === 1 || i === 4) {
      assert.equal(gen.delta.relinkedRows, 2)
      assert.deepEqual(gen.constraints(work.ref).pins, [work.ref, i === 1 ? late.ref : end.ref])
    }
  }
})

test('an exception after index maintenance leaves the previous snapshot and shared buckets intact', () => {
  const cache = createReaderCache({ createIndex(gen) {
    if (gen.header.version === 2) throw Error('rejected_generation')
  } })
  const old = publish(cache, projection([first, ...background], 1))
  assert.throws(() => publish(cache, projection([edited, ...background], 2)), /rejected_generation/)
  assert(old.valid())
  assert.deepEqual(search(old, 'oldmeasure'), [first.ref])
  assert.deepEqual(search(old, 'newmeasure'), [])
  const next = publish(cache, projection([first, ...background], 3))
  assert.equal(next.delta.indexedRows, 0)
  assert.equal(next.delta.unindexedRows, 0)
  compare(next, ['oldmeasure', 'newmeasure', 'raven:21', 'haze:35', 'related Westward', 'common'])
})

test('skipping disposable projection maps preserves all rows, expiry and relation validation', () => {
  const input = { workspaceId, head: 'h', at, records: [first, ...background] }
  const full = projectKnowledge(input)
  const lean = projectKnowledge(input, { secondaryIndexes: false })
  assert.deepEqual(lean.candidates, full.candidates)
  assert.deepEqual(lean.byRef, full.byRef)
  assert.equal(lean.expires, full.expires)
  for (const key of ['byAlias', 'byEntity', 'incoming']) {
    assert(full[key].size > 0)
    assert(!Object.hasOwn(lean, key))
  }
  for (const secondaryIndexes of [false, true]) {
    const attempt = extra => projectKnowledge({ ...input, records: [{ ...first, ...extra }] }, { secondaryIndexes })
    assert.throws(() => attempt({ aliases: [42] }), /invalid_knowledge_record/)
    assert.throws(() => attempt({ relations: [{ type: 'linked', ref: 'invalid ref' }] }), /invalid_knowledge_relation/)
  }
})
