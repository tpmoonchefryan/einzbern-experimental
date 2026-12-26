// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'
import { semanticChoice } from '../policies/semantic.mjs'
import { retrievalSubject, subjectChoice } from '../policies/subject.mjs'
import { validatePrediction } from '../runtime/contract.mjs'

const work = { kind: 'work', ref: 'work:one', key: 'PROJECT-WORK-1', recordKind: 'Initiative',
  decidedIn: ['minutes:obsolete'], title: '确认来访登记要求' }
const active = { kind: 'minutes', ref: 'minutes:active#D1', key: 'ACTIVE', title: '登记流程说明' }
const old = { ...active, ref: 'minutes:obsolete#D1', status: 'obsolete', key: 'RETIRED', successor: active.ref }
const card = { kind: 'card', ref: 'knowledge:one', key: 'NOTE', scope: 'project', title: '负责接待 [PROJECT-WORK-1]' }
const extra = { ...active, ref: 'minutes:other#D1', key: 'OTHER', title: '例会日期' }
const pool = [work, active, card, extra].map(r => ({ status: 'valid', revision: '1', text: r.title, ...r }))
const graph = new Map([[work.ref, [active.ref]]])
const subject = { score: .4, background_peak: .11, background_rms: .08, lead: .03 }
const scores = (...values) => values.map((score, i) =>
  ({ ref: pool[i].ref, score, background_peak: .12, background_rms: .085 }))
const pair = (sign = subject) => scores(.32, .21, .13, .12).map((v, i) => i ? v : { ...v, subject: sign })
const choose = (rows, p = pool, links = graph, slots = 3) => semanticChoice(rows, p, links, slots)
const all = Array.from({ length: 40 }, (_, i) => ({ ...pool[0], decidedIn: [],
  ref: i ? 'work:item' + i : work.ref, key: 'TASK-' + i, title: '任务安排 ' + i }))
const wide = (...values) => scores(...values).map((entry, i) => ({ ...entry, ref: all[i].ref }))
const original = wide(.33, .23, .12)
const focused = wide(.52, .26, .14)
const topic = 'visitor registration at the front desk'
const query = 'Please find previous records about ' + topic + '?'

test('only a single plain retrieval clause can supply an unchanged subject', () => {
  assert.equal(retrievalSubject(query, original, all), topic)
  assert.equal(retrievalSubject('The current task concerns ' + topic + '. Look up previous records.', original, all), topic)
  assert.equal(retrievalSubject('此前关于访客进楼登记都有哪些决定？', pair(), pool), '访客进楼登记')
  assert(!retrievalSubject('此前关于访客进楼登记都有哪些决定？', original, all))
  for (const prompt of [topic, 'What was decided about badges?', 'Review prior records on ' + topic + ' or tickets',
    'Do not search for ' + topic, query + ' Replace the approved process.', 'Find records for TASK-2 on ' + topic,
    'Compare our rules for ' + topic, '请查询关于访客登记以及票据留存有哪些规定', '除了访客登记还有什么要求']) {
    assert(!retrievalSubject(prompt, original, all), prompt)
    assert(!retrievalSubject(prompt, pair(), pool), prompt)
  }
  assert(!retrievalSubject(query, original, pool))
  assert(!retrievalSubject(query, wide(.2, .1, .05), all))
})

test('a shared topic cannot replace a verified current link, a unique card, or a full visible pool', () => {
  assert.deepEqual(choose(pair()), { refs: [active.ref, work.ref], reason: 'cross_language_subject' })
  assert(!choose(pair(), pool, new Map()))
  assert(!choose(pair(), pool, new Map([[work.ref, [old.ref]]])))
  assert(!choose(pair(), pool, graph, 1))
  assert(!choose(pair(), [...pool, { ...pool[0], ref: 'work:extra' }]))
  assert(!choose(pair(), pool.map(r => r.kind === 'card' ? { ...r, scope: 'user' } : r)))
  assert(!choose(pair(), pool.map(r => r.kind === 'card' ? { ...r, title: '确认来访登记要求 [PROJECT-WORK-1]' } : r)))
  assert(!choose(pair(), pool.map(r => r.kind === 'minutes' ? { ...r, status: 'obsolete' } : r)))
})

test('shared wording close to background or without a sufficient lead vetoes a weak linked choice', () => {
  for (const sign of [{ ...subject, score: .25 }, { ...subject, background_peak: .31 },
    { ...subject, lead: .01, background_rms: .1 }, { ...subject, background_rms: .14 }]) {
    const rows = pair(sign)
    rows[1].score = .26
    rows[2].score = .16
    assert(choose(rows.map(({ subject, ...item }) => item)))
    assert(!choose(rows))
  }
})

test('focused retrieval needs two agreeing rankings and full background evidence', () => {
  const check = (a, b) => subjectChoice(a, b, all, new Map(), 3)
  assert.deepEqual(check(original, focused), { refs: [work.ref], reason: 'cross_language_focused' })
  assert(!check(original, undefined))
  assert(!check(wide(.3,.29,.14), focused))
  assert(!check(original, wide(.42,.26,.12)))
  assert(!check(original, focused.map((v, i) => ({ ...v, ref: focused[(i + 1) % 3].ref }))))
  assert(!check(original, focused.map(v => ({ ...v, background_rms: undefined }))))
  assert(!check(original, focused.map(v => ({ ...v, background_peak: .5 }))))
  assert(!subjectChoice(original, focused, all.slice(0, 8), new Map(), 3))
})

test('a second read reuses one verified generation and cannot override explicit successors or a source change', async () => {
  const seen = []
  const worker = { readPolicy: 'fusion', async projected(slot, scope, eligible, text) {
    seen.push({ eligible, text })
    return { ranked: [], abstain: true, reason_code: 'NO_TERM_SUPPORT',
      cross_language: text === topic ? focused : original }
  } }
  const generation = valid => prepare({ pool: all, header: { perPromptBytes: 1600, headEventHash: 'fixture' },
    projectId: 'one', workspaceId: 'one' }, valid)
  const request = { slot: 'R', query, limit: 3 }
  const out = await decide(generation(() => true), worker, request)
  assert.equal(out.trace.model.selection, 'cross_language_focused')
  assert.deepEqual(out.result.refs, [work.ref])
  assert.deepEqual(seen.map(r => r.text), [query, topic])
  assert.equal(seen[0].eligible, seen[1].eligible)
  seen.length = 0
  await assert.rejects(decide(generation(() => seen.length === 0), worker, request), /snapshot_changed/)
  assert.equal(seen.length, 1)
  seen.length = 0
  const g = prepare({ pool: [...pool, old], header: { perPromptBytes: 1600, headEventHash: 'fixture' },
    projectId: 'one', workspaceId: 'one' }, () => true)
  const pinned = await decide(g, worker, { ...request, query: old.ref })
  assert.deepEqual(pinned.result.refs, [active.ref])
  assert.equal(seen.length, 1)
})

test('a fragment match vetoes both direct and focused recovery, even with strong support', async () => {
  const weak = pair({ ...subject, phrase_margin: .009999 })
  const enough = pair({ ...subject, phrase_margin: .01 })
  assert(choose(enough))
  assert(!choose(weak))
  assert(subjectChoice(enough, enough, pool, graph, 3))
  assert(!subjectChoice(weak, enough, pool, graph, 3))
  assert(!subjectChoice(enough, weak, pool, graph, 3))
  const generation = prepare({ pool, header: { perPromptBytes: 1600, headEventHash: 'fixture' },
    projectId: 'one', workspaceId: 'one' }, () => true)
  let count = 0
  const worker = { readPolicy: 'fusion', async projected(...args) {
    count++
    assert.equal(args[8].subject, topic)
    return { ranked: [], abstain: true, reason_code: 'NO_TERM_SUPPORT', cross_language: weak }
  } }
  const out = await decide(generation, worker, { slot: 'R', query, limit: 3 })
  assert.equal(count, 1)
  assert.deepEqual(out.result.refs, [])
})

test('a complete ranking permits only finite subject statistics and an optional bounded phrase margin', () => {
  const request = { slot: 'R', trace_id: 't', candidates: pool }
  const validate = cross_language => validatePrediction(request, {
    ...request, bundle_id: 'b', elapsed_ms: 1, abstain: true, reason_code: 'NO_TERM_SUPPORT',
    ranked: pool.map(r => ({ ref: r.ref, revision: '1', score: 1 })), cross_language,
  }, 'b')
  validate(pair())
  validate(pair({ ...subject, phrase_margin: -.02 }))
  for (const bad of [pair(null), pair({ ...subject, text: 'no input text' }), pair({ ...subject, score: Infinity }),
    ...[NaN, Infinity, '0', null, -4.01, 4.01].map(phrase_margin => pair({ ...subject, phrase_margin })),
    pair({ ...subject, phrase_margin: .1, fragment: 'no input text' }),
    pair({ ...subject, lead: 3 }), pair({ ...subject, background_peak: NaN }), pair({ ...subject, background_rms: 0 }),
    pair().slice(0, 3), pair().map(v => ({ ...v, subject }))]) {
    assert.throws(() => validate(bad), /invalid_semantic_evidence/)
  }
})
