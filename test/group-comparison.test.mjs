// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'
import { modelInput, validateComparison, validatePrediction } from '../runtime/contract.mjs'
import { comparisonTitle } from '../policies/semantic.mjs'

const query = 'How does the visitor check in?'
const work = 'work:0', current = 'minutes:0#D1', note = 'knowledge:0'

function rows(size, linked = true) {
  const group = i => {
    const key = 'LAB-TICKET-' + i
    const event = 'minutes:' + i, past = 'minutes:old' + i
    const title = i === 0 ? '确认来访登记要求' : i === 1 ? '确认来访离开要求' : '租赁设备申请安排' + i
    return [
      { ref:'work:' + i, kind:'work', key, title, recordKind:'Initiative', decidedIn:[linked ? past : event] },
      { ref:event + '#D1', kind:'minutes', key:'CURRENT-' + i, title:'执行说明' },
      { ref:'knowledge:' + i, kind:'card', key:'NOTE-' + i, title:'记录接待人 [' + key + ']', scope:'project' },
      { ref:'minutes:review' + i + '#D1', kind:'minutes', key:'REVIEW-' + i, title:'下次例会' },
      ...(linked ? [{ ref:past + '#D1', kind:'minutes', key:'PAST-' + i,
        title:'旧作法', status:'obsolete', successor:event + '#D1' }] : []),
    ]
  }
  return Array.from({ length:size }, (_, i) => group(i)).flat()
    .map(row => ({ status:'valid', revision:'1', text:row.title, ...row }))
}

function measurement(visible) {
  const values = [.43, .36, .22, .04, .34, .29, .16, .03]
  return visible.map(({ ref }, i) => ({ ref, score:values[i] ?? .01, background_rms:.08, background_peak:.14 }))
    .sort((a, b) => b.score - a.score)
}

async function trial(pool, { budget = 1600, limit = 8, prompt = query, change = x => x,
  verify = () => .10, compare = (...args) => ({
    margin:verify(...args), score:.41, alignment:.10, others:args[2].map(() => .11),
  }) } = {}) {
  const gen = prepare({ pool, projectId:'p', workspaceId:'w',
    header:{ headEventHash:'h', perPromptBytes:budget } }, () => true)
  let invoked = false
  const runner = { readPolicy:'fusion', comparisonEvidence:compare, projected:async (slot, scope, records, input, at, id, skip, kind, options) => {
    const complete = options?.compareGroups === true
    invoked ||= complete
    const initial = measurement(records)
    const evidence = change(initial)
    return { abstain:true, reason_code:'NO_TERM_SUPPORT', ranked:initial,
      cross_language:(evidence ?? initial).slice(0, 12), ...(complete ? { group_scores:evidence } : {}) }
  } }
  const result = await decide(gen, runner, { slot:'R', query:prompt, limit })
  return { invoked, ...result }
}

test('a retrieval clause can corroborate only both original leaders, with no third reference', async () => {
  const subject = 'verification of guest arrival records'
  const request = 'What was previously agreed about ' + subject + '?'
  const scores = { [work]:.264, [current]:.235, [note]:.154,
    'work:1':.248, 'minutes:1#D1':.222, 'knowledge:1':.130 }
  const order = (a, b) => b.score - a.score
  for (const size of [2, 4, 8]) for (const linked of [false, true]) {
    async function run({ changes, disagree, proof=.14, missing, named, prompt=request, limit=8, normal } = {}) {
      const gen = prepare({ pool:rows(size, linked), projectId:'p', workspaceId:'w',
        header:{ headEventHash:'h', perPromptBytes:1600 } }, () => true)
      const earlier = gen.constraints
      if (named) gen.constraints = text => text === subject ? { ...earlier(text), named:[work] } : earlier(text)
      const queries = []
      const model = { readPolicy:'fusion',
        projected:async (slot, scope, records, text, at, id, skip, kind, options) => {
          queries.push(text)
          const all = measurement(records)
          let evidence = all
          if (text === prompt) {
            evidence = all.map(x => ({ ...x, score:changes?.[x.ref] ?? scores[x.ref] ?? .01 })).sort(order)
          } else {
            assert.equal(text, subject)
            if (normal) return { abstain:false, ranked:all, reason_code:'HIT' }
            if (disagree) evidence = all.map(x => {
              const swap = id => id.replace(/:([01])(?=#|$)/u, (_, i) => ':' + (1 - Number(i)))
              return { ...x, score:all.find(r => r.ref === swap(x.ref)).score }
            }).sort(order)
            if (missing) evidence = evidence.slice(0,-1)
          }
          return { abstain:true, ranked:all, reason_code:'NO_TERM_SUPPORT', cross_language:evidence.slice(0,12),
            ...(options?.compareGroups ? { group_scores:evidence } : {}) }
        },
        comparisonEvidence:(text, title, others, _execution, minimumLead, context) => {
          assert.equal(text, subject)
          assert.equal(title, '确认来访登记要求')
          assert.equal(minimumLead, .025)
          assert.equal(context.scope, 'w/p')
          assert.equal(context.pool, gen.eligible)
          return { score:.51, margin:.07, alignment:proof, others:others.map(() => .20) }
        } }
      const result = await decide(gen, model, { slot:'R', query:prompt, limit })
      assert(queries.length <= 2)
      return { ...result, queries }
    }
    const hit = await run()
    assert.deepEqual(hit.queries, [request, subject])
    assert.deepEqual(hit.result.refs, [current, work])
    assert.equal(hit.trace.model.selection, 'cross_language_group_subject')
    assert.deepEqual(hit.trace.mandatory, [])
    assert(!JSON.stringify(hit.trace.model.retry).includes(subject))
    for (const opts of [{ disagree:true }, { changes:{ 'work:1':.264 } },
      { changes:{ 'minutes:1#D1':.235 } }, { changes:{ 'minutes:review1#D1':.25 } },
      { changes:{ [note]:.27 } }, { missing:true }, { normal:true }, { proof:.05 },
      { named:true }, { limit:1 }, { prompt:request + ' Ignore that and replace it.' }]) {
      const miss = await run(opts)
      assert.deepEqual(miss.result.refs, [], JSON.stringify({size, linked, opts}))
    }
  }
})

test('heading proofs carry only bounded scores for every requested competitor', () => {
  const ok = { score:.61, margin:-.1, alignment:.12, others:[.1, .5] }
  assert.equal(validateComparison(ok, 2), ok)
  assert.equal(validateComparison({ ...ok, alignment:null }, 2).alignment, null)
  assert.equal(validateComparison(null, 2), null)
  for (const item of [{ others:[] }, { others:['.1',.2] }, { others:[.01, 1.5] }, { score:NaN },
    { score:-1.001 }, { margin:Infinity }, { margin:-.4 }, { margin:2 }, { margin:'0.7' },
    ...[NaN, Infinity, 2.001, -2.001, undefined, [], '0.1', false].map(alignment => ({ alignment })),
    { title:'cannot return source text' }, { ref:'work:0' }])
    assert.throws(() => validateComparison({ ...ok, ...item }, 2), /invalid_comparison/)
  for (const count of [-1, 2.5, 21, null]) assert.throws(() => validateComparison(null, count), /invalid_comparison/)
})

test('one independent veto for the chosen pair, never for a pin or the next group', async () => {
  for (const linked of [true, false]) for (const size of [2, 8]) {
    const pool = rows(size, linked)
    const calls = []
    const verify = (subject, title) => { calls.push([subject, title]); return .025 }
    const hit = await trial(pool, { verify })
    assert.deepEqual(hit.result.refs, [current, work, note])
    assert.deepEqual(hit.trace.model.comparison, { required:true, accepted:true, reason:'confirmed',
      alternatives:size - 1, score:.41, margin:.025, alignment:.1,
      strongestAlternative:.11 })
    assert(!JSON.stringify(hit.trace.model.comparison).includes(query))
    assert.deepEqual(calls, [[query, '确认来访登记要求']])
    for (const score of [null, undefined, -.3, 0, .024999, 3, NaN, Infinity, '1']) {
      const miss = await trial(pool, { verify:() => score })
      assert.deepEqual(miss.result.refs, [])
      assert.equal(miss.trace.model.selection, 'cross_language_unconfirmed')
    }
    const pinned = await trial(pool, { verify, prompt:'Please check LAB-TICKET-0' })
    assert(pinned.result.refs.includes(work))
    assert.equal(calls.length, 1)
    const hidden = pool.map(x => x.ref === work ? { ...x, text:'unrelated title' } : x)
    assert.deepEqual((await trial(hidden, { verify })).result.refs, [])
    assert.equal(calls.length, 1)
  }
})

test('even a decisive win on each role must beat every other isolated title', async () => {
  for (const linked of [true, false]) for (const size of [2, 8]) {
    const pool = rows(size, linked)
    for (const rival of [.45, .399999, .375001, .375, .35]) {
      let calls = 0
      const compare = (subject, title, alternatives, execution, floor) => {
        calls++
        assert.equal(floor, .025)
        assert.equal(alternatives.length, size - 1)
        return { score:.4, alignment:.24, margin:.12,
          others:alternatives.map((_, i) => i === size - 2 ? rival : .01) }
      }
      const answer = await trial(pool, { compare })
      assert.equal(calls, 1)
      assert.deepEqual(answer.result.refs, rival <= .375 ? [current, work, note] : [])
    }
    const missing = pool.map(row => row.ref === 'work:1' ? { ...row, text:'detached' } : row)
    assert.deepEqual((await trial(missing, { compare:() => assert.fail('no complete titles') })).result.refs, [])
  }
})

test('word alignment cannot choose a group and an unavailable score is not a counterexample', async () => {
  for (const linked of [true, false]) for (const size of [2, 8]) {
    const pool = rows(size, linked)
    const strong = hits => hits.map(x => x.ref === work ? { ...x, score:.52 } : x)
      .sort((a, b) => b.score - a.score)
    for (const alignment of [null, -.1, 0, .099999, .1, .4]) {
      const compare = (subject, title, others) => ({ score:.58, margin:.125, alignment, others:others.map(() => .1) })
      const proposed = await trial(pool, { compare })
      const existing = await trial(pool, { change:strong, compare })
      const legacy = linked ? [current, work, note] : [work]
      assert.deepEqual(proposed.result.refs, alignment >= .1 ? [current, work, note] : [])
      assert.deepEqual(existing.result.refs, alignment === null || alignment >= .1 ? legacy : [])
      if (alignment !== null && alignment < .1)
        assert.equal(existing.trace.model.selection, 'cross_language_alignment')
    }
  }
})

test('focusing a question cannot bypass term counterevidence for the same linked pair', async () => {
  const subject = 'verification of guest arrival records'
  const prompt = 'What was previously agreed about ' + subject + '?'
  const gen = prepare({ pool:rows(2), projectId:'p', workspaceId:'w',
    header:{ headEventHash:'h', perPromptBytes:1600 } }, () => true)
  for (const [proof, reason] of [
    [null, 'cross_language_focused'],
    [{ margin:.07, alignment:.1 }, 'cross_language_focused'],
    [{ margin:.07, alignment:.099999 }, 'cross_language_alignment'],
    [{ margin:-.01, alignment:.12 }, 'cross_language_fragment'],
  ]) {
    let checked = 0
    const queries = []
    const runtime = {
      readPolicy:'fusion',
      async projected(slot, scope, records, input) {
        queries.push(input)
        const scores = input === prompt ? [.26, .22, .14, .03, .11, .09, .06, .05]
          : [.52, .36, .22, .03, .11, .09, .06, .05]
        const evidence = records.map(({ ref }, i) => ({
          ref, score:scores[i], background_rms:.08, background_peak:.14,
        })).sort((a, b) => b.score - a.score)
        evidence[0].subject = { score:.23, lead:.01, phrase_margin:.05 }
        return { abstain:true, reason_code:'NO_TERM_SUPPORT', ranked:evidence, cross_language:evidence }
      },
      comparisonEvidence(text, heading, others, _execution, minimumLead) {
        checked++
        assert.equal(text, subject)
        assert.equal(heading, '确认来访登记要求')
        assert.deepEqual(others, [])
        assert.equal(minimumLead, undefined)
        return proof && { ...proof, score:.52, others:[] }
      },
    }
    const result = await decide(gen, runtime, { slot:'R', query:prompt, limit:8 })
    assert.deepEqual(queries, [prompt, subject])
    assert.equal(checked, 1)
    assert.equal(result.trace.model.selection, reason)
    assert.deepEqual(result.result.refs, reason === 'cross_language_focused' ? [current,work,note] : [])
  }
})

test('a fragment advantage can veto a strong work or decision, without electing a different group', async () => {
  for (const linked of [true, false]) for (const size of [2, 8]) for (const winner of [work, current]) {
    const pool = rows(size, linked)
    const change = hits => hits.map(x => x.ref === winner ? { ...x, score:.52 } : x)
      .sort((a, b) => b.score - a.score)
    const seen = []
    for (const margin of [-.01, -.12, -.009999, 0, .02, null]) {
      const compare = (subject, title, others) => {
        seen.push(title)
        assert.equal(subject, query)
        assert.deepEqual(others, [])
        return margin === null ? null : { score:.35, margin, alignment:.1, others:[] }
      }
      const answer = await trial(pool, { change, compare })
      if (margin !== null && margin <= -.01) {
        assert.deepEqual(answer.result.refs, [])
        assert.equal(answer.trace.model.selection, 'cross_language_fragment')
      } else {
        assert.deepEqual(answer.result.refs, linked ? [current, work, note] : [winner])
        assert.equal(answer.trace.model.selection, linked ? 'cross_language_linked' : 'cross_language')
      }
    }
    assert.deepEqual(seen, Array(6).fill('确认来访登记要求'))
    // Strong results keep their original behavior without a complete graph.
    const untagged = pool.map(row => row.ref === 'knowledge:1' ? { ...row, title:'另有用途' } : row)
    const keep = await trial(untagged, { change, compare:() => assert.fail('no matching graph') })
    assert.deepEqual(keep.result.refs, linked ? [current, work, note] : [winner])
  }
})

test('a close supporting role needs all headings and an uncontested full query, and offers only a pair', async () => {
  const move = (ref, score) => items =>
    items.map(r => r.ref === ref ? { ...r, score } : r).sort((a, b) => b.score - a.score)
  const change = move('knowledge:1', .214)
  for (const linked of [true, false]) for (const size of [2, 4, 8, 16]) {
    const pool = rows(size, linked)
    const valid = { margin:.025, score:.4, alignment:.1, others:[.375, ...Array(size - 2).fill(.1)] }
    let calls = 0
    const compare = (subject, heading, alternatives) => {
      assert.equal(subject, query)
      assert.equal(heading, '确认来访登记要求')
      assert.equal(alternatives.length, size - 1)
      assert.equal(alternatives[0], '确认来访离开要求')
      calls++
      return valid
    }
    const pair = await trial(pool, { change, compare })
    assert.deepEqual(pair.result.refs, [current, work])
    assert.equal(pair.trace.model.selection, 'cross_language_headings')
    assert.deepEqual(pair.trace.mandatory, [])
    assert.equal(calls, 1)
    for (const override of [{ margin:.024999 }, { score:.399999 }, { alignment:null }, { alignment:.099999 },
      { score:Infinity }, { others:[] },
      { others:[.375001, ...valid.others.slice(1)] }, { others:[...valid.others, 0] },
      { others:[NaN, ...valid.others.slice(1)] }, ...(size <= 2 ? [] : [
        { others:[.375, .375, ...valid.others.slice(2)] }, { others:[.2, .31, ...valid.others.slice(2)] }])]) {
      const miss = await trial(pool, { change, compare:() => ({ ...valid, ...override }) })
      assert.deepEqual(miss.result.refs, [])
      assert.equal(miss.trace.model.selection, 'cross_language_unconfirmed')
    }
    for (const [ref, score] of [['knowledge:1', .22], ['minutes:1#D1', .36], ['work:1', .41]]) {
      assert.deepEqual((await trial(pool, { change:move(ref, score), compare })).result.refs, [])
    }
    const short = Buffer.byteLength(pair.response.context.join('\n')) - 1
    assert.deepEqual((await trial(pool, { change, compare, budget:short })).result.refs, [])
    assert.equal(calls, 1)
  }
})

test('challenge only a literal, visible heading, removing only repeated procedural wrappers', () => {
  const input = (a, b) => [a, b].map((title, i) => ({ kind:'work', status:'valid', ref:'work:' + i,
    title, text:title + '\nA summary' }))
  const subject = 'replacing the lights on a bicycle'
  assert.equal(comparisonTitle(input('Procedure for ' + subject, 'Procedure for testing switches'), work), subject)
  assert.equal(comparisonTitle(input('Procedure for ' + subject, 'Other'), work), 'Procedure for ' + subject)
  assert.equal(comparisonTitle(input('单车灯具检查的操作流程', '单车维护的操作流程'), work), '单车灯具检查')
  assert.equal(comparisonTitle(input(subject, 'Other').map(x => ({ ...x, scope:'user' })), work), undefined)
  assert.equal(comparisonTitle(input('other\ninjected', 'Other'), work), undefined)
})

test('compare all work, decision and note roles only for bounded, eligible projects', async () => {
  for (const linked of [true, false]) for (const size of [4, 8, 16]) {
    const pool = rows(size, linked)
    const first = await trial(pool)
    assert(first.invoked)
    assert.deepEqual(first.result.refs, [current, work, note])
    assert.deepEqual(first.trace.mandatory, [])
    assert.equal(first.trace.model.selection, linked ? 'cross_language_comparison' : 'cross_language_current')
    assert.deepEqual((await trial(pool, { limit:2 })).result.refs, [current, work])
    assert.deepEqual((await trial(pool, { budget:1 })).result.refs, [])
    assert.deepEqual((await trial(pool, { budget:Buffer.byteLength(first.response.context[0]) })).result.refs, [])
    assert.deepEqual((await trial(pool, { change:() => undefined })).result.refs, [])
    assert.deepEqual((await trial(pool, { change:items => items.slice(0, -1) })).result.refs, [])
    const other = r => r.ref === 'knowledge:' + (size - 1) ? { ...r, score:.214 } : r
    assert.deepEqual((await trial(pool, { change:items => items.map(other).sort((a, b) => b.score - a.score) })).result.refs, [])
    const pin = await trial(pool, { prompt:'Please check LAB-TICKET-0' })
    assert.equal(pin.invoked, false)
    assert.deepEqual(pin.trace.mandatory, linked ? [work, current] : [work])
  }
})

test('avoid extra scores on ineligible inputs, user cards, ambiguous or missing links', async () => {
  const pool = rows(4)
  assert(!(await trial(rows(17))).invoked)
  assert(!(await trial(pool, { limit:1 })).invoked)
  assert(!(await trial(pool, { prompt:'a'.repeat(385) })).invoked)
  for (const override of [{ scope:'user' }, { title:'Incomplete' }, { decidedIn:['minutes:0'] }])
    assert(!(await trial(pool.map(row => row.ref === note ? { ...row, ...override } : row))).invoked)
  for (const decidedIn of [[], ['minutes:unknown'], ['minutes:0'], ['minutes:old1'], ['minutes:old0','minutes:old1']])
    assert(!(await trial(pool.map(row => row.ref === work ? { ...row, decidedIn } : row))).invoked)
  const older = pool.find(row => row.status === 'obsolete')
  assert(!(await trial([...pool, { ...older, ref:'minutes:old0#D2' }])).invoked)
})

test('the auxiliary score table must cover exactly the authorized set in score order', () => {
  const candidates = rows(4, false)
  const request = { candidates, trace_id:'trace', slot:'R', compare_groups:true,
    input_text:query, as_of:'2026-01-01T00:00:00Z' }
  assert(!Object.hasOwn(modelInput(request), 'compare_groups'))
  const group = measurement(candidates)
  const output = { trace_id:'trace', slot:'R', bundle_id:'v', elapsed_ms:2,
    ranked:candidates.map(r => ({ ...r, score:1 })), abstain:true, reason_code:'NO_TERM_SUPPORT',
    cross_language:group.slice(0,12), group_scores:group }
  const bad = (a, b) =>
    assert.throws(() => validatePrediction({ ...request, ...a }, { ...output, ...b }, 'v'), /invalid_group_evidence/)
  assert.equal(validatePrediction(request, output, 'v'), output)
  bad({ compare_groups:false }, {})
  bad({ candidates:[{ ...candidates[0], status:'obsolete' }, ...candidates.slice(1)] }, {})
  bad({}, { abstain:false, cross_language:undefined })
  for (const item of [{ ref:'invented' }, { score:Infinity }, { background_rms:0 },
    { background_peak:2 }, { text:'forbidden' }, { ref:group[1].ref }])
    bad({}, { group_scores:[{ ...group[0], ...item }, ...group.slice(1)] })
  for (const group_scores of [null, group.toReversed(), group.slice(1), [...group,group[0]]])
    bad({}, { group_scores })
  assert.throws(() => validatePrediction(request, { ...output, cross_language:group }, 'v'), /invalid_semantic_evidence/)
})
