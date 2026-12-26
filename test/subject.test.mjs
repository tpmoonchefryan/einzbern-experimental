// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'
import { relatedNote, semanticChoice } from '../policies/semantic.mjs'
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

test('competition requires distinct verified groups to agree across all roles', () => {
  const second = { ...pool[0], ref: 'work:two', key: 'PROJECT-WORK-2', title: '核对离开手续' }
  const other = { ...pool[1], ref: 'minutes:two#D1' }
  const note = { ...pool[2], ref: 'knowledge:two', title: '离开确认单 [PROJECT-WORK-2]' }
  const visible = [pool[0], second, pool[1], other, pool[2], note, pool[3]]
  const relationships = new Map([...graph, [second.ref, [other.ref]]])
  const votes = (values = [.41, .37, .34, .28, .20, .18, .12]) =>
    values.map((score, i) => ({ ref: visible[i].ref, score, background_peak: .15, background_rms: .09 }))
      .sort((a, b) => b.score - a.score)
  const compare = (r = votes(), p = visible, l = relationships, n = 3) => choose(r, p, l, n)
  const win = compare()
  assert.deepEqual(win, { refs: [active.ref, work.ref, card.ref], reason: 'cross_language_comparison' })
  assert.deepEqual(compare(votes(), [...visible].reverse()), win)
  assert.deepEqual(compare(votes(), visible, relationships, 2).refs, [active.ref, work.ref])
  assert(!compare(votes(), visible, relationships, 1))
  for (const values of [
    [.41, .37, .28, .34, .20, .18, .12], [.41, .37, .34, .28, .18, .20, .12],
    [.41, .39, .34, .32, .20, .18, .12], [.41, .37, .34, .28, .20, .18, .35],
    [.41, .37, .34, .28, .20, .20, .12], [.30, .27, .24, .12, .18, .15, .10],
  ]) assert(!compare(votes(values)))
  assert(!compare(votes().slice(0, 6)))
  assert(!compare(votes(), visible, graph))
  assert(!compare(votes(), visible, new Map([...graph, [second.ref, [active.ref]]])))
  assert(!compare(votes(), visible, new Map([...graph, [second.ref, [active.ref, other.ref]]])))
  for (const invalid of [{ scope: 'user' }, { status: 'obsolete' },
    { title: second.title + ' [PROJECT-WORK-2]' }])
    assert(!compare(votes(), visible.map(r => r === note ? { ...r, ...invalid } : r)))
})

test('a unique project note can occupy an unused slot without displacing the first three', async () => {
  const rows = [work, active, extra, card].map(v => ({ ref: v.ref }))
  const top = rows.slice(0, 3).map(v => v.ref)
  const choose = (p = pool, r = rows, s = top, l = graph) => relatedNote(p, r, s, l)
  assert.equal(choose(), card.ref)
  assert(!choose(pool, rows.slice(0, 3)))
  assert(!choose(pool, rows, [...top].reverse()))
  assert(!choose(pool, rows, top, new Map()))
  assert(!choose(pool, rows, top, new Map([...graph, [card.ref, [extra.ref]]])))
  for (const invalid of [{ scope: 'user' }, { title: 'Informal ' + work.key },
    { title: 'Both [UNRELATED] [' + work.key + ']' }, { title: work.title + ' [' + work.key + ']' }])
    assert(!choose(pool.map(r => r.kind === 'card' ? { ...r, ...invalid } : r)))
  const runtime = { readPolicy: 'fusion', async projected() {
    return { ranked: rows, abstain: false, reason_code: 'RANKED' }
  } }
  const gen = perPromptBytes => prepare({ pool: [...pool, old], header: { perPromptBytes, headEventHash: 'g' },
    projectId: 'one', workspaceId: 'one' }, () => true)
  const run = (limit, bytes) => decide(gen(bytes), runtime, { slot: 'R', query: topic, limit })
  const standard = await run(3, 1600)
  const open = await run(8, 1600)
  const tight = await run(8, standard.result.bytes)
  assert.equal(open.trace.model.selection, 'linked_project_note')
  assert.deepEqual(open.result.refs, [...standard.result.refs, card.ref])
  assert.deepEqual(tight.response.context, standard.response.context)
  assert.equal(tight.result.bytes, standard.result.bytes)
})

test('a weaker project card requires two strong leaders separated from all other records', () => {
  const votes = (rms = .06) => {
    const result = scores(.37, .32, .13, .17)
    result[2].background_rms = rms
    return [result[1], result[0], result[3], result[2]].map((e, i) =>
      ({ ...e, score: [.37,.32,.17,.13][i] }))
  }
  assert.deepEqual(choose(votes()), { refs: [active.ref, work.ref, card.ref], reason: 'cross_language_pair' })
  assert(!choose(votes(.08)))
  const weak = votes()
  weak[1].background_peak = .24
  assert(!choose(weak))
  const close = votes()
  close[2].score = .28
  assert(!choose(close))
  assert(!choose(votes(), pool, new Map()))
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
