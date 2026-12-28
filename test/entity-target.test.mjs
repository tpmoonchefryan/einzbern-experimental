// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { prepare } from '../engine/generation.mjs'
import { createRecallIndex, nativeRecall } from '../engine/global-recall.mjs'
import { decide } from '../policies/resident.mjs'

const at = '2026-08-01T00:00:00Z'
const workspaceId = 'workspace:fixture'
const head = '4'.repeat(64)
const id = 'Probe-42'
const probe = { ref: 'knowledge:probe', entityIds: [id], title: 'Probe calibration code',
  text: 'Probe-42 uses calibration code K19.', projectId: 'project:local',
  relations: [{ type: 'related', ref: 'knowledge:west' }] }
const west = { ref: 'knowledge:west', entityIds: ['Hub-7'], title: 'Western relay',
  text: 'Western relay on channel 17. The uplink capacity is 20 Mbps.', aliases: ['Throughput'],
  projectId: 'project:remote', relations: [{ type: 'related', ref: 'knowledge:other' }] }
const other = { ...west, ref: 'knowledge:other', entityIds: ['Hub-8'], projectId: probe.projectId,
  title: 'Eastern relay', text: 'Eastern relay on channel 11.', relations: [], aliases: [] }
const rows = [probe, west, other]
function view(records = rows) {
  return projectKnowledge({ workspaceId, head, at, records: records.map(row => ({
    kind: 'card', revision: '1', types: ['event'], ...row,
  })) })
}
function fixture(records = rows, budget = 1600) {
  const header = { headEventHash: head, workspaceId, perPromptBytes: budget }
  return prepare({ workspaceId, projectId: probe.projectId, header, pool: view(records).candidates }, () => true)
}
async function simulated(generation, query, first = west, reason = 'RANKED', limit = 3) {
  const runtime = {
    readPolicy: 'fusion',
    async projected(slot, scope, candidates) {
      assert.equal(candidates, generation.eligible)
      return { abstain: reason !== 'RANKED', reason_code: reason,
        ranked: first ? [{ ref: first.ref, revision: '1', score: 1 }] : [] }
    },
  }
  return decide(generation, runtime, { slot: 'R', query, at, limit })
}
const queries = [
  'Probe-42, which channel does its relay use?',
  'Probe-42 对应中继的信道是什么？',
  'Probe-42 の中継器のチャンネルは何ですか？',
  'Probe-42 ¿Qué canal usa su repetidor?',
  'What is the uplink capacity of the relay for Probe-42?',
  'Probe-42 → throughput?',
]
test('a literal entity anchors the question, the one-hop field determines the target', async () => {
  const gen = fixture()
  const index = createRecallIndex(view())
  for (const query of queries) {
    const refs = [west.ref, probe.ref]
    assert.deepEqual(nativeRecall(gen, { query }).references.map(r => r.ref), refs, query)
    assert.deepEqual(index.search({ query, limit: 1 }).refs, [west.ref])
    assert.deepEqual(index.search({ query, semantic: [{ ref: other.ref, revision: '1' }] }).refs, refs)
    for (const reason of ['RANKED', 'NO_TERM_SUPPORT']) {
      const { result, trace } = await simulated(gen, query, west, reason)
      assert.deepEqual(result.refs, refs, query)
      assert.equal(trace.model.selection, 'entity_link')
      assert.equal(trace.model.ranked[0].ref, west.ref)
      assert.equal(trace.model.abstain, reason !== 'RANKED')
    }
    assert.deepEqual((await simulated(gen, query, west, 'ABSTAIN')).result.refs, [])
  }
})

test('direct facts stay direct, an unsupported field or missing code abstains even with a model lead', async () => {
  const gen = fixture()
  for (const query of [id, id + ' の情報', 'What is the calibration code for Probe-42?']) {
    assert.deepEqual((await simulated(gen, query)).result.refs, [probe.ref])
    assert.deepEqual(nativeRecall(gen, { query }).references.map(r => r.ref), [probe.ref])
  }
  const negative = [
    'Which serial number is printed on Probe-42?', 'What is the billing code for Probe-42?',
    'Probe-42 What is the warranty of the linked relay?', 'Probe-42 对应中继的保修期是多久？',
    'How long is the warranty on this probe, Probe-42?', 'Probe-404 channel',
  ]
  for (const query of negative) {
    assert.deepEqual(nativeRecall(gen, { query }).context, [], query)
    assert.deepEqual((await simulated(gen, query)).result.refs, [], query)
  }
  const mention = fixture([{ ...probe, entityIds: ['alternative'], title: 'Revised shipment',
    text: 'The shipment for Probe-42 is scheduled for tomorrow.' }])
  const query = 'What is the customs fee for the Probe-42 shipment?'
  assert.deepEqual(nativeRecall(mention, { query }).context, [])
  assert.deepEqual((await simulated(mention, query, probe)).result.refs, [])
})

test('equal owners, unresolved siblings and withdrawn targets cannot be chosen by order or project', async () => {
  const both = { ...probe, relations: [...probe.relations, { type: 'related', ref: other.ref }] }
  const query = queries[0]
  for (const records of [[both, west, other], [probe, west, { ...other, entityIds: [id] }],
    [probe, { ...west, withdrawn: true }, other], [probe, { ...west, validUntil: at }, other]]) {
    for (const ordered of [records, records.toReversed()]) {
      const gen = fixture(ordered)
      assert.deepEqual(nativeRecall(gen, { query }).context, [])
      assert.deepEqual((await simulated(gen, query, other)).result.refs, [])
    }
  }
  const gen = fixture([both, west, other])
  assert.deepEqual((await simulated(gen, 'Probe-42 Which channel does the western relay use?', other)).result.refs,
    [west.ref, probe.ref])
  assert.deepEqual((await simulated(gen, 'Probe-42 throughput?', other)).result.refs, [west.ref, probe.ref])
})

test('incoming links are usable without transitive expansion or weakening delivery constraints', async () => {
  const reverse = [{ ...probe, relations: [] }, { ...west, relations: [{ ref: probe.ref, type: 'related' }] }]
  const gen = fixture(reverse)
  const query = queries[0]
  const first = await simulated(gen, query, west, 'RANKED', 1)
  assert.deepEqual(first.result.refs, [west.ref])
  const budget = first.result.bytes
  assert.deepEqual((await simulated(fixture(reverse, budget), query)).result.refs, [west.ref])
  const tooSmall = await simulated(fixture(reverse, 1), query)
  assert.deepEqual(tooSmall.result.refs, [])
  assert.equal(tooSmall.result.bytes, 0)
  const long = fixture([probe, { ...west, title: '長'.repeat(120) }], 310)
  assert.deepEqual(nativeRecall(long, { query: id }).references.map(r => r.ref), [probe.ref])
  assert.deepEqual(nativeRecall(long, { query }).context, [])
  assert.deepEqual((await simulated(long, query)).result.refs, [])
  const pinned = nativeRecall(gen, { query: probe.ref + ' ' + query })
  assert.equal(pinned.references[0].ref, probe.ref)
  assert.equal(pinned.recallCounts.mandatory, 1)
  const stale = createRecallIndex(view())
  assert.throws(() => stale.search({ query, semantic: [{ ref: west.ref, revision: 'stale' }] }), /unknown_ref_or_revision/)
})

async function expectEvidence(gen, query, expected, lead) {
  assert.deepEqual(nativeRecall(gen, { query }).references.map(row => row.ref), expected, query)
  for (const reason of ['RANKED', 'NO_TERM_SUPPORT', 'ABSTAIN']) {
    const { result, trace } = await simulated(gen, query, lead, reason)
    assert.deepEqual(result.refs, reason === 'ABSTAIN' ? [] : expected, query + ' ' + reason)
    assert.equal(trace.model.reason_code, reason)
  }
}

test('a Chinese compound field can cross a written boundary without losing a qualifier', async () => {
  for (const separator of ['', ' ', '的']) {
    const receiver = { ...west, title: '采集器', text: '采集器' + separator + '检测间隔为 38 秒。' }
    const gen = fixture([probe, receiver])
    for (const joiner of ['', ' ', '的']) {
      const prefix = id + ' 关联的采集器' + joiner
      await expectEvidence(gen, prefix + '检测间隔是多少？', [west.ref, probe.ref], probe)
      await expectEvidence(gen, prefix + '校准间隔是多少？', [], west)
      await expectEvidence(gen, prefix + '保修期有几年？', [], west)
    }
  }
})

test('a color value can supply a field, only for the object it describes', async () => {
  for (const text of ['屏框是宝石蓝。', '屏框呈浅灰色。', '屏框颜色为米色。']) {
    const gen = fixture([{ ...probe, text: text + '按钮是金属。' }, west])
    for (const query of ['屏框是什么颜色？', '屏框什么颜色？', '屏框的颜色是什么？']) {
      await expectEvidence(gen, id + ' ' + query, [probe.ref], west)
    }
    for (const query of ['按钮是什么颜色？', '屏框是什么材质？', '屏框的重量是多少？']) {
      await expectEvidence(gen, id + ' ' + query, [], probe)
    }
  }
})

test('a measured limit supplies its dimension without borrowing a unit from another clause', async () => {
  const gen = fixture([probe, { ...west, title: 'East loading bay',
    text: 'The hoist limit is 125.5 kilograms. The load weighs 120 kg.' }])
  const positive = 'What is the weight limit of the hoist used by Probe-42?'
  await expectEvidence(gen, positive, [west.ref, probe.ref], probe)
  await expectEvidence(gen, 'What is the speed limit of the hoist used by Probe-42?', [], west)
  await expectEvidence(gen, 'What is the weight limit of the runway used by Probe-42?', [], west)
  for (const text of ['The hoist limit is 14 m/s. The load is 4 tonnes.',
    'The hoist limit is 10, with a cargo of 4 tons.', 'The hoist limit is unknown. The weight is 4 tons.']) {
    await expectEvidence(fixture([probe, { ...west, text }]), positive, [], west)
  }
  const self = fixture([{ ...probe, text: 'The limit is 800 lb.' }])
  await expectEvidence(self, 'Probe-42 What is the weight limit?', [probe.ref], probe)
  await expectEvidence(self, 'Probe-42 What is the speed limit?', [], probe)
})

test('a relative clause identifying a Spanish anchor is separate from the requested action', async () => {
  const pass = { ...probe, title: 'Tarjeta', text: 'El cierre de la tarjeta es el martes.',
    relations: [west, other].map(row => ({ type: 'related', ref: row.ref })) }
  const hall = { ...west, title: 'Sala', text: 'La apertura de la sala es el miércoles.' }
  const patio = { ...other, title: 'Patio', text: 'El cierre del patio es el jueves.' }
  for (const rows of [[pass, hall, patio], [patio, hall, pass]]) {
    const gen = fixture(rows)
    const relative = ' que admite la tarjeta Probe-42?'
    await expectEvidence(gen, '¿Cuándo se abre la sala' + relative, [hall.ref, pass.ref], pass)
    await expectEvidence(gen, '¿Cuándo se cierra el patio' + relative, [patio.ref, pass.ref], pass)
    await expectEvidence(gen, '¿Cuándo se cierra la sala' + relative, [], hall)
    await expectEvidence(gen, '¿De qué material es la tarjeta Probe-42?', [], pass)
  }
})

test('a final particle preserves color evidence, including the original negative statement', async () => {
  const query = id + ' 屏框是什么颜色？'
  for (const text of ['屏框是宝石蓝的。', '屏框是浅灰色的。', '屏框呈金色了。', '屏框不是紫色的。']) {
    const gen = fixture([{ ...probe, text }, west])
    await expectEvidence(gen, query, [probe.ref], west)
    assert.equal(gen.byRef.get(probe.ref).text, text)
  }
  for (const text of ['屏框是金属的。', '屏框是未知的。', '屏框是蓝的配件。',
    '屏框是金属的，按钮是紫色的。', '屏框是金属的。按钮是紫色的。']) {
    await expectEvidence(fixture([{ ...probe, text }, west]), query, [], probe)
  }
})
