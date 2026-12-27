// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepare } from '../engine/generation.mjs'
import { candidateHits, deliver } from '../engine/delivery.mjs'
import { assist, focusedLookup } from '../policies/focus.mjs'
import { decide } from '../policies/resident.mjs'
import { chooseProfile, Resident } from '../runtime/resident.mjs'
import { diagnose } from '../traces/diagnose.mjs'
import { equalSignBody, handoff, simulate, verifyHandoff, verifyReadHandoff } from '../eval/colab-case.mjs'

const item = (key, title, extras) => ({
  kind: 'card', status: 'valid', ref: 'knowledge:' + key, key, title, text: title, revision: '1', ...extras,
})
const auth = item('KB-TRANSFER', handoff.title)
const fillers = [item('LAW', 'Approval rules'), item('NOTES', 'Session notes'), item('LAB', 'Lab results')]
const pool = [...fillers, auth]
const generation = (items = pool, valid = () => true) => prepare({
  pool: items, workspaceId: 'workspace:demo', projectId: 'project:lab',
  header: { perPromptBytes: 1600, headEventHash: 'h' },
}, valid)
const runtime = (readPolicy, abstain = false) => ({
  readPolicy,
  projected: async (slot, scope, available, query, at, traceId, skip) => ({
    ranked: available.filter(c => !skip.includes(c.ref)).map((c, i) => ({ ref: c.ref, score: 10 - i })),
    abstain, reason_code: abstain ? 'ABSTAIN' : 'RANKED',
  }),
})
const request = { query: handoff.query, slot: 'R', limit: 3, at: '2026-01-01T00:00:00Z' }

test('browser handoff retrieves a reference, requires a separate read and checks the global auth option', async () => {
  const gen = generation()
  const old = await decide(gen, runtime('lora'), request)
  const next = await decide(gen, runtime('assisted'), request)
  assert(!old.result.refs.includes(auth.ref))
  assert.deepEqual(next.result.refs, [fillers[0].ref, fillers[1].ref, auth.ref])
  assert.equal(next.trace.model.selection, 'tool')
  const hint = next.response.context.at(-1)
  assert(!hint.includes('--auth'))
  assert.equal(verifyHandoff(hint, handoff.check, simulate), 'missing_constraint')
  assert.equal(verifyHandoff(handoff.body, [['colab', 'usage'], ['colab', 'sessions']], simulate), 'invalid_command')
  assert.equal(verifyHandoff(handoff.body, handoff.check, simulate), 'preflight_verified')
  assert.equal(verifyHandoff(handoff.body, handoff.check, argv => ({ ...simulate(argv), interactive: true })), 'preflight_failed')
  assert.equal(verifyHandoff(handoff.body, handoff.check, () => ({ interactive:false, exitCode:0, visible:0 })), 'usage_unverified')
  assert.equal(verifyHandoff(handoff.body, handoff.check, () => ({ interactive:false, exitCode:0, usageReadable:true })), 'sessions_unverified')
})

test('a title, a current body and a noninteractive preflight are three separate handoff checks', async () => {
  const { response } = await decide(generation(), runtime('fusion'), request)
  const scope = { workspaceId:'workspace:demo', headEventHash:response.headEventHash }
  const shown = { ...response, ...scope, schemaVersion:'tcrn.recall-candidates.v1' }
  const card = { ref:auth.ref, kind:'card', ok:true, record:{ body:equalSignBody } }
  const read = { ...scope, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', records:[card] }
  const never = () => assert.fail('a missing source or invalid command cannot authorize a probe')
  const check = (result, instructions = handoff.check) =>
    verifyReadHandoff(shown, result, auth.ref, instructions, never)
  assert.equal(verifyReadHandoff({ ...shown, context:[] }, read, auth.ref, handoff.check, never), 'not_delivered')
  for (const override of [{ workspaceId:'other' }, { headEventHash:'new' }, { reasonCode:'UNKNOWN' },
    { records:[] }, { records:[{ ...card, ok:false }] }, { records:[card,card] },
    { records:[{ ...card, ref:'user/' + auth.ref }] }, { records:[{ ...card, kind:'minutes' }] }])
    assert.equal(check({ ...read, ...override }), 'unverified_read')
  for (const body of [handoff.title, 'Avoid --auth=adc.', '--auth adcx', equalSignBody + ' Or --auth oauth2.'])
    assert.equal(check({ ...read, records:[{ ...card, record:{ body } }] }), 'missing_constraint')
  const joined = ['usage','sessions'].map(verb => ['colab','--auth=adc',verb])
  for (const body of [handoff.body, equalSignBody]) for (const commands of [handoff.check, joined]) {
    const result = { ...read, records:[{ ...card, record:{ body } }] }
    const seen = []
    assert.equal(verifyReadHandoff(shown, result, auth.ref, commands, argv => {
      seen.push(argv)
      return simulate(argv)
    }), 'preflight_verified')
    assert.deepEqual(seen, commands)
  }
  for (const commands of [[], Array(2), [joined[0]], joined.toReversed(), [...joined,joined[0]],
    [joined[0],['colab','sessions']], [joined[0],['colab','sessions','--auth=adc']],
    [joined[0],['colab','--auth=adc','--auth=oauth2','sessions']]])
    assert.equal(check(read, commands), 'invalid_command')
  for (const result of [null, {}, { exitCode:0, usageReadable:true }, { interactive:false, exitCode:1 }])
    assert.equal(verifyHandoff(equalSignBody, joined, () => result), 'preflight_failed')
  for (const visible of [-1, '0', undefined, 1.5, Infinity])
    assert.equal(verifyHandoff(equalSignBody, joined, argv => ({ ...simulate(argv), visible })), 'sessions_unverified')
})

test('a mixed task may use one tool pair with an intervening phrase, without constants for a product', () => {
  const card = item('S', 'Delta Console automatic mapping')
  const options = [card, item('X', 'Other name')]
  assert.equal(focusedLookup(options, '环境切换时验证 DELTA 的本地 Console，交接前做哪些检查？').ref, card.ref)
  assert.equal(focusedLookup(options, 'Delta with a very long unrelated task followed by Console'), null)
  assert.equal(focusedLookup(options, 'Delta'), null)
  assert.equal(focusedLookup(options, 'Console Delta'), null)
  assert.equal(focusedLookup(options, 'Delta Console automatic mapping').reason, 'title')
  assert.equal(focusedLookup([...options, item('Y', 'Delta Console guide')], 'Delta Console'), null)
  assert.equal(focusedLookup([...options, auth], 'Delta Console and Colab CLI'), null)
  assert.equal(focusedLookup([item('X', card.title, { status: 'obsolete' })], card.title), null)
  assert.equal(focusedLookup([item('X', card.title, { status: 'withdrawn' })], 'Delta Console'), null)
  assert.equal(focusedLookup([item('X', card.title, { kind: 'minutes' })], 'Delta Console'), null)
  assert.equal(focusedLookup([...options, item('X', card.title)], card.title), null)
  assert.deepEqual(assist(options, card.title, ['alpha'], () => false).chosen, ['alpha'])
})

test('exact titles may prioritize one available record, never overrule a pin or abstention', async () => {
  const gen = generation()
  const single = { ...request, query: handoff.title, limit: 1 }
  const chosen = await decide(gen, runtime('assisted'), single)
  assert.deepEqual(chosen.result.refs, [auth.ref])
  const weak = await decide(gen, runtime('assisted', true), single)
  assert.deepEqual(weak.result.refs, [])
  const pinned = await decide(gen, runtime('assisted'), { ...single, query: 'LAW. ' + handoff.query })
  assert.deepEqual(pinned.result.refs, [fillers[0].ref])
  const w = await decide(gen, runtime('assisted'), { ...request, slot: 'W', kind: 'card' })
  assert.equal(w.trace.applied_mode, 'fusion')
  assert(!w.response.suggestions.includes(auth.ref))
  let checks = 0
  await assert.rejects(decide(generation(pool, () => ++checks === 1), runtime('assisted'), request), /snapshot_changed/)
})

test('linked successors take priority when the last optional result exceeds the count limit', () => {
  const hits = candidateHits(pool)
  const selected = fillers.map(c => c.ref)
  const hard = { pins: [], links: new Map([[selected[0], [auth.ref]]]) }
  const packed = deliver(hits, hard, selected, 1600, 3)
  assert.deepEqual(packed.refs, [auth.ref, selected[0], selected[1]])
  assert.equal(packed.decisions.at(-1).reason, 'over_limit')
  const history = [{ kind: 'pool', payload: { candidates: [[selected[2], '1', 'valid', 'optional']] } },
    { kind: 'pack', payload: { items: [[selected[2], 'over_limit']] } }]
  assert.equal(diagnose(history, selected[2]).stage, 'over_limit')
  assert.throws(() => deliver(hits, { ...hard, pins: [selected[2]] }, selected, 1600, 1), /mandatory_exceeds_limit/)
  assert.throws(() => deliver(hits, hard, selected, 1, 3), /mandatory_over_budget/)
  assert.deepEqual(deliver(hits, hard, selected, 1600).refs, [auth.ref, ...selected])
})

test('policy is a local worker choice, independent of untrusted request fields', async () => {
  assert.equal(new Resident(null).readPolicy, 'fusion')
  assert.throws(() => new Resident(null, { readPolicy: 'other' }), /invalid_read_policy/)
  const old = await decide(generation(), runtime('lora'), { ...request, readPolicy: 'assisted' })
  assert.equal(old.trace.applied_mode, 'lora')
  assert(!old.result.refs.includes(auth.ref))
})
test('one narrower query can confirm a tool, two abstentions and an unrelated second ranking stay empty', async () => {
  for (const result of ['confirmed', 'unrelated', 'weak']) {
    const inputs = []
    const first = runtime('assisted', true)
    const engine = { readPolicy: 'assisted', projected: async (...args) => {
      inputs.push(args[3])
      if (inputs.length === 1) return first.projected(...args)
      const second = await runtime('assisted', result === 'weak').projected(...args)
      if (result !== 'unrelated') second.ranked.reverse()
      return second
    } }
    const out = await decide(generation(), engine, request)
    assert.deepEqual(inputs, [handoff.query, 'colab cli'])
    assert.deepEqual(out.result.refs, result === 'confirmed' ? [auth.ref] : [])
    assert.equal(out.trace.model.retry.rank, result === 'unrelated' ? 4 : 1)
    assert(!JSON.stringify(out.trace.model.retry).includes('colab'))
  }
})

test('no retry for a direct tool query, an explicit reference, or invalidated scope', async () => {
  for (const query of ['Colab CLI', 'LAW ' + handoff.query]) {
    const out = await decide(generation(), runtime('assisted', true), { ...request, query })
    assert(!out.trace.model.retry)
    assert.deepEqual(out.result.refs, query.startsWith('LAW') ? [fillers[0].ref] : [])
  }
  let valid = true
  const stale = { readPolicy: 'assisted', projected: async (...args) => {
    assert(valid)
    valid = false
    return runtime('assisted', true).projected(...args)
  } }
  await assert.rejects(decide(generation(pool, () => valid), stale, request), /snapshot_changed/)
})

test('default fusion uses no R adapter, matches the handoff and only offers supported cards', async () => {
  const read = new Resident(null).readPolicy
  assert.equal(chooseProfile('R', read), 'frozen')
  assert.equal(chooseProfile('W', 'fusion'), 'frozen')
  assert.equal(chooseProfile('W', 'lora'), 'w1')
  const result = await decide(generation(), runtime(read), { ...request, readPolicy: 'lora' })
  assert.equal(result.trace.applied_mode, 'fusion')
  assert(result.result.refs.includes(auth.ref))
  const silent = await decide(generation(), runtime(read, true), request)
  assert.deepEqual(silent.result.refs, [])
  assert.equal(silent.trace.model.retry, undefined)
  const engine = runtime(read)
  const predict = engine.projected
  engine.projected = async (...args) => {
    assert.equal(args.at(-1), 'card')
    return { ...await predict(...args), matched_refs: [fillers[1].ref, 'unverified'] }
  }
  const w = await decide(generation(), engine, { ...request, slot: 'W', kind: 'card' })
  assert.deepEqual(w.response.suggestions, [fillers[1].ref])
})

test('fusion can confirm a unique pair after insufficient terms, only for a read without pins', async () => {
  for (const [slot, query, calls] of [['R', handoff.query, 2], ['R', 'LAW ' + handoff.query, 1],
    ['R', 'Colab CLI', 1], ['W', handoff.query, 1]]) {
    const inputs = []
    const engine = { readPolicy: 'fusion', projected: async (...args) => {
      inputs.push(args[3])
      const pred = await runtime('fusion', inputs.length === 1).projected(...args)
      if (inputs.length === 1) pred.reason_code = 'NO_TERM_SUPPORT'
      else pred.ranked.reverse()
      return pred
    } }
    const out = await decide(generation(), engine, { ...request, slot, kind: 'card', query })
    assert.equal(inputs.length, calls)
    if (calls === 2) {
      assert.equal(inputs[1], 'colab cli')
      assert.deepEqual(out.result.refs, [auth.ref])
      assert.equal(out.trace.model.selection, 'confirmed_tool')
    } else {
      assert.equal(out.trace.model.retry, undefined)
    }
  }
})
