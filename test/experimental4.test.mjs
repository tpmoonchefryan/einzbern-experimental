// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { advise } from '../hosts/advisory.mjs'
import { decide } from '../policies/resident.mjs'
import { semanticChoice } from '../policies/semantic.mjs'
import { validatePrediction } from '../runtime/contract.mjs'
import { prepare } from '../engine/generation.mjs'
import { delivery } from '../traces/delivery.mjs'
import { setTelemetry } from '../traces/consent.mjs'
import { Journal } from '../traces/store.mjs'

const binding = { libraryId: 'lib', libraryPath: '/lib', entry: { projectId: 'project', projectPath: '/project' } }
const proof = { user: '/user' }
const ready = () => ({ diagnostic: { slot: 'W', route: 'model', head: 'now' },
  response: { headEventHash: 'now', suggestions: [] } })
const deferred = () => ({ diagnostic: { slot: 'W', route: 'deferred', head: 'new' },
  response: { headEventHash: 'new', suggestions: [], fallback: 'index_building' } })
const instant = async () => {}

test('only an idempotent W prediction can be retried against a fresh head', async () => {
  const pauses = []
  const response = await advise(async ({ checkScope, remaining }) => {
    checkScope(binding, proof)
    assert(remaining() > 0)
    if (!pauses.length) throw Error('snapshot_changed')
    if (pauses.length === 1) return deferred()
    if (pauses.length === 2) throw Object.assign(Error('write'), { code: 'EPIPE' })
    return ready()
  }, ms => pauses.push(ms))
  assert.deepEqual(response.diagnostic.retries, ['snapshot_changed', 'index_building', 'EPIPE'])
  assert.equal(response.diagnostic.attempts, 4)
  assert.equal(response.response.headEventHash, 'now')
  assert(pauses.every((ms, i) => ms >= [25,75,200][i] && ms < [50,150,400][i]))
})

test('deferred stays deferred, stale results and shutdown cannot become successful empty advice', async () => {
  const result = await advise(async ({ checkScope }) => { checkScope(binding, proof); return deferred() }, instant)
  assert.equal(result.diagnostic.route, 'deferred')
  assert.equal(result.diagnostic.attempts, 4)
  for (const [message, expected] of [['snapshot_changed',4], ['service_closed',4], ['unsafe_source',1],
    ['inactive',1], ['targeted_review',1], ['service_deadline',1], ['invalid_projection',1]]) {
    let calls = 0
    await assert.rejects(advise(async () => { calls++; throw Error(message) }, instant), new RegExp(message))
    assert.equal(calls, expected)
  }
  for (const reply of [ready(), deferred()]) {
    reply.response.headEventHash = 'other'
    await assert.rejects(advise(({ checkScope }) => { checkScope(binding, proof); return reply }, instant),
      /invalid_advice/)
  }
  let now = 0
  await assert.rejects(advise(({ checkScope }) => {
    checkScope(binding, proof)
    now += 60001
    return ready()
  }, instant, () => now), /service_deadline/)
})

test('a W retry never follows a changed project, workspace or user library', async () => {
  for (const field of ['libraryId', 'libraryPath', 'projectId', 'projectPath', 'user']) {
    let attempts = 0
    await assert.rejects(advise(({ checkScope }) => {
      if (!attempts++) { checkScope(binding, proof); throw Error('snapshot_changed') }
      checkScope({ ...binding, [field]: 'x', entry: { ...binding.entry, [field]: 'x' } }, { ...proof, [field]: 'x' })
      return ready()
    }, instant), /scope_mismatch/)
    assert.equal(attempts, 2)
  }
})

const record = (kind, ref, key, extra) => ({ kind, ref, key, text: 'A long sample title', title: key,
  status: 'valid', revision: '1', ...extra })
const old = record('minutes','minutes:old#D1','EARLY',{ status: 'obsolete', successor: 'minutes:new#D1' })
const current = record('minutes','minutes:new#D1','ACTIVE')
const work = record('work','work:one','SYN-JOB-1',{ decidedIn: ['minutes:old'], recordKind: 'Initiative', title: 'Preserve the orchard boundary' })
const card = record('card','knowledge:one','NOTE',{ title: 'Retain [SYN-JOB-1]', scope: 'project' })
const pool = [work, current, card, old]
const prep = (bytes = 1600) => prepare({ pool, workspaceId: 'lib', projectId: 'p',
  header: { headEventHash: 'h', perPromptBytes: bytes } }, () => true)
const scores = (...values) => values.map((score, i) => ({ ref: pool[i].ref, score }))
const contrasted = signals => signals.map(item => ({ ...item, background_peak: .11, background_rms: .07 }))
const linked = contrasted(scores(0.34, 0.31, 0.17))
const req = { slot: 'R', query: '此前的任务决定是什么', limit: 3 }
const worker = {
  readPolicy: 'fusion', projected: async () => ({ ranked: scores(3,2,1), abstain: true,
    reason_code: 'NO_TERM_SUPPORT', cross_language: linked }),
}

test('R only recovers linked evidence from an active successor with sufficient budget', async () => {
  const out = await decide(prep(), worker, req)
  assert.deepEqual(out.result.refs, [current.ref, work.ref, card.ref])
  assert.equal(out.trace.model.selection, 'cross_language_linked')
  assert.equal(out.trace.model.abstain, true)
  assert.equal(out.response.reasonCode, 'RECALL_READY')
  const small = await decide(prep(), worker, { ...req, limit: 1 })
  assert.deepEqual(small.result.refs, [])
  await assert.rejects(decide(prep(1), worker, req), /mandatory_over_budget/)
  const pinned = await decide(prep(), worker, { ...req, query: old.ref })
  assert.deepEqual(pinned.result.refs, [current.ref])
  assert.deepEqual((await decide(prep(), { ...worker, readPolicy: 'lora' }, req)).result.refs, [])
})

test('cross-script recheck cannot infer links, force a competing card, or resolve ties', () => {
  assert.equal(semanticChoice(linked, pool, new Map(), 3), undefined)
  const links = prep().constraints('query').links
  for (const evidence of [scores(.51,.5),scores(.5,.46,.45),scores(.33,.27,.29),scores(.31,.24,.23,.1)]) {
    assert.equal(semanticChoice(evidence, pool, new Map(), 3), undefined)
  }
  const other = { ...card, ref: 'knowledge:other' }
  assert.equal(semanticChoice(linked, [...pool, other], links, 3), undefined)
  assert.equal(semanticChoice(linked, [work,current,{ ...card, scope: 'user' }], links, 3), undefined)
  assert.equal(semanticChoice(linked, [work, current, { ...card, title: work.title + ' [SYN-JOB-1]' }],
    links, 3), undefined)
  assert.equal(semanticChoice(linked, [...pool, { ...work, ref: 'other' }], links, 3), undefined)
  const pair = scores(.38,.36,.11)
  assert.equal(semanticChoice(pair, pool, links, 3), undefined)
  Object.assign(pair[0], { pair_floor: .86, pair_gap: .027 })
  assert.deepEqual(semanticChoice(pair, pool, links, 3).refs, [current.ref, work.ref])
  assert.equal(semanticChoice(scores(.39,.1), pool, links, 1), undefined)
  const agree = scores(.39,.1)
  Object.assign(agree[0], { dense: .88, gap: .04 })
  assert.deepEqual(semanticChoice(agree, pool, links, 1).refs, [work.ref])
})

test('narrow cross-language work matches require both the graph and distinct project evidence', async () => {
  const g = prep()
  const links = g.constraints('query').links
  const weak = contrasted(scores(.25,.14,.13))
  const choose = (e=weak, p=g.eligible, graph=links, n=3) => semanticChoice(e,p,graph,n)
  assert.deepEqual(choose(), { refs:[current.ref,work.ref,card.ref], reason:'cross_language_corroborated' })
  assert.deepEqual(choose(undefined,undefined,undefined,2).refs, [current.ref,work.ref])
  assert.equal(choose(undefined,undefined,undefined,1), undefined)
  assert.equal(choose(undefined,undefined,new Map()), undefined)
  assert.equal(choose(undefined,undefined,new Map([[work.ref,[current.ref,'another']]])), undefined)
  assert.equal(choose(scores(.25,.14,.13)), undefined)
  assert.equal(choose(contrasted(scores(.25,.14,.09))), undefined)
  assert.equal(choose(contrasted(scores(.25,.13,.13))), undefined)
  const reversed = contrasted(scores(.25,.12,.13)).sort((a,b) => b.score - a.score)
  assert.equal(choose(reversed), undefined)
  assert.equal(choose(weak.map(row => ({ ...row, background_rms: null }))), undefined)
  assert.equal(choose(weak.map(row => ({ ...row, background_peak: null }))), undefined)
  assert.equal(choose(contrasted(scores(.25,.18,.16))), undefined)
  const background = weak.map(r=>({...r,background_peak:.21}))
  assert.equal(choose(background), undefined)
  const tied = contrasted(scores(.26,.25,.14)).map(r=>({...r,background_peak:.16,background_rms:.09}))
  assert.deepEqual(choose(tied).refs, [current.ref,work.ref,card.ref])
  assert.equal(choose(tied.map(r=>({...r,background_rms:.12}))), undefined)
  for (const conflict of [
    {...card,scope:'user'}, {...card,title:'Generic reminders'}, {...card,title:work.title+' ['+work.key+']'},
    {...card,status:'obsolete'}, {...card,title:'Retain ['+work.key+'9]'},
  ]) assert.equal(choose(undefined,[work,current,conflict]), undefined)
  for (const conflict of [work,card,current]) {
    const row={...conflict,ref:'extra'}
    assert.equal(choose(undefined,[...g.eligible,row]), undefined)
    const ev=[...weak,{...weak.at(-1),ref:'extra',score:.12}]
    if (conflict !== current) assert.equal(choose(ev,[...g.eligible,row]), undefined)
  }
  assert.equal(choose(undefined,[work,{...current,status:'obsolete'},card]),undefined)
  const stub = { ...worker, projected:async (...args)=>({...await worker.projected(...args),cross_language:weak}) }
  const delivered = await decide(g,stub,req)
  assert.deepEqual(delivered.result.refs, [current.ref,work.ref,card.ref])
  assert.equal(delivered.trace.model.abstain,true)
  await assert.rejects(decide(prep(4),stub,req),/mandatory_over_budget/)
  assert.deepEqual((await decide(g,stub,{...req,query:old.ref})).result.refs,[current.ref])
})

test('semantic evidence must be unique, ordered, finite and belong to the returned R ranking', () => {
  const request = { trace_id: 'a', slot: 'R', candidates: pool.slice(0,3) }
  const prediction = { trace_id: 'a', slot: 'R', abstain: true, reason_code: 'NO_TERM_SUPPORT',
    bundle_id: 'b', elapsed_ms: 1, ranked: scores(3,2,1).map(r => ({ ...r, revision:'1' })) }
  const validate = cross_language => validatePrediction(request, { ...prediction, cross_language }, 'b')
  validate(linked)
  for (const bad of [[linked[0], linked[0]], scores(.2,.3), scores(1.1), scores(NaN),
    [{ ref: old.ref, score: .6 }], [{ ...linked[0], dense: .85, gap: -1 }],
    [{...linked[0],background_peak:NaN}], [{...linked[0],background_rms:0}],
    [{...linked[0],background_peak:1.2}], [{...linked[0],background_rms:undefined}]]) {
    assert.throws(() => validate(bad), /invalid_semantic_evidence/)
  }
})

test('delivery metrics reflect only final UTF-8 lines, independent of index count and server emission', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-delivery-'))
  t.after(() => dir.remove())
  const path = join(dir.path, 'events.sqlite')
  const diagnostics = []
  const start = () => delivery(dir.path, 'codex', info => diagnostics.push(info))
  await start().finish(['secret'])
  assert(!existsSync(path))
  setTelemetry(dir.path, true)
  const aborted = start()
  setTelemetry(dir.path, false)
  setTelemetry(dir.path, true)
  await aborted.finish(['secret'])
  assert(!existsSync(path))
  const receipt = start()
  receipt.source({ route:'model', slot:'R', indexedCount:4200, selectedCount:3, packedCount:2,
    trace:'not-a-trace', private:'secret' })
  await receipt.finish(['书','📦'])
  await receipt.finish(['duplicate'])
  await start().finish([], 10, true)
  const journal = new Journal(dir.path)
  try {
    const review = journal.review()
    assert.deepEqual(review.delivered, { requests: 2, empty: 1, entries: 2, bytes: 8 })
    assert.equal(review.traces + review.incomplete + review.emitted, 0)
    const payloads = journal.db.prepare("SELECT payload FROM events WHERE kind='delivery' ORDER BY rowid").all()
    assert.doesNotMatch(JSON.stringify(payloads), /secret|书|📦|not-a-trace/u)
    assert.equal(JSON.parse(payloads[0].payload).indexedCount, 4200)
    assert.equal(JSON.parse(payloads[1].payload).overBudget, true)
  } finally { journal.close() }
  assert.equal(diagnostics.at(-1).deliveredBytes, 0)
  setTelemetry(dir.path, false)
  writeFileSync(join(dir.path, 'telemetry.json'), 'broken')
  await start().finish([])
  assert.equal(diagnostics.at(-1).empty, true)
})
