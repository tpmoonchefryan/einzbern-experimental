// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepare } from '../engine/generation.mjs'
import { assemble } from '../engine/library.mjs'
import { decide } from '../policies/resident.mjs'
import { modelInput, validateComparison, validatePrediction } from '../runtime/contract.mjs'

// Synthetic records, controlled numeric evidence and the real assembly and packing paths.
const query = 'visitor arrival registration'
const titles = ['确认来访登记要求', '确认来访离开要求', '租赁设备申请安排']
const pair = ['minutes:live0#D1', 'work:0']
const projectId = 'project:sample'
const file = 'docs/forms/arrival.md'
const typed = 'decision:012345678901234567890123'
const proof = { score:.551873, margin:.058517, alignment:.154388, others:[.300976] }

function group(i, linked, change) {
  const key = 'TASK-SAMPLE-' + i
  const old = 'minutes:past' + i, live = 'minutes:live' + i
  const title = i === 1 && change.unrelated ? titles[2] : titles[i]
  const work = { id:'work:' + i, externalKey:key, title, summary:'核对来访登记信息',
    kind:'Initiative', status:'planned', revision:2,
    relations:{ forward:{ decidedIn:[linked ? old : live] } } }
  const minutes = [
    { id:old, decisions:[{ number:1, text:title, status:'obsolete', supersededBy:{ decision:live + '#D1' } }] },
    { id:live, title:'执行说明', decisions:[{ number:1, text:'提交收据', status:'valid' }] },
    { id:'minutes:free' + i, title:'日程', decisions:[{ number:1, text:'周三复核', status:'valid' }] },
  ]
  const note = { id:'knowledge:' + i, externalKey:'CARD-SAMPLE-' + i, projectId, scope:'project',
    subject:'归档凭据 [' + key + ']', summary:'保留原件', ...(i === 0 ? change.card : change.otherCard) }
  const [task, decision, card, free] = [
    [change.first ?? .475293, change.current ?? .234180, .186501, .039821],
    [.238994, change.rival ?? .154005, change.note ?? .073537, change.free ?? .039821],
    [.14, .11, .10, .03],
  ][i]
  return { work, minutes, note, scores:{ [work.id]:task, [live + '#D1']:decision,
    [(note.scope === 'user' ? 'user/' : '') + note.id]:card, [minutes[2].id + '#D1']:free } }
}

async function trial(linked, reverse, change = {}) {
  const groups = (change.third ? [0,1,2] : [0,1]).map(i => group(i, linked, change))
  if (reverse) groups.reverse()
  const cards = scope => ({ records:groups.map(g => g.note).filter(n => n.scope === scope) })
  const { candidates } = assemble({ projectId }, 'sample', groups.flatMap(g => g.minutes),
    groups.map(g => g.work), { project:cards('project'), user:cards('user') })
  const gen = prepare({ projectId, workspaceId:'workspace', pool:candidates,
    header:{ headEventHash:'sample', perPromptBytes:change.budget ?? 1600 } }, () => true)
  const scores = Object.assign({}, ...groups.map(g => g.scores))
  const evidence = gen.eligible.map(({ ref }) =>
    ({ ref, score:scores[ref], background_peak:.14, background_rms:.08 })).sort((a,b) => b.score - a.score)
  assert.deepEqual(evidence.slice(0,2).map(r => r.ref), ['work:0', change.samePair ? pair[0] : 'work:1'])
  evidence[0].subject = { score:.21, lead:.01, phrase_margin:-.178544, background_peak:.14, background_rms:.08 }
  const original = structuredClone(evidence)
  let calls = 0, comparisons = 0
  const model = {
    readPolicy:'fusion',
    projected(slot, scope, rows, text, at, trace_id) {
      calls++
      assert.equal(text, query)
      const ranked = rows.map(({ ref, revision }) => ({ ref, revision, score:scores[ref] }))
        .sort((a,b) => b.score - a.score)
      return validatePrediction({ slot, trace_id, candidates:rows }, { slot, trace_id, elapsed_ms:0,
        bundle_id:'sample', abstain:true, ranked, cross_language:evidence, reason_code:'NO_TERM_SUPPORT' }, 'sample')
    },
    comparisonEvidence(text, title, alternatives, execution, floor) {
      comparisons++
      assert.equal(text, query)
      assert.equal(title, titles[0])
      assert.deepEqual(alternatives, groups.map(g => g.work).filter(w => w.id !== pair[1]).map(w => w.title))
      assert.equal(floor, .025)
      return validateComparison(change.proof === null ? null : { ...proof, ...change.proof }, alternatives.length)
    },
  }
  const run = await decide(gen, model, { slot:'R', query, limit:change.limit ?? 8 })
  assert.equal(calls, 1)
  assert.deepEqual(evidence, original)
  assert.deepEqual(run.trace.mandatory, [])
  assert.deepEqual(run.trace.model.selected, run.result.refs)
  assert.equal(run.response.context.length, run.result.refs.length)
  assert.equal(Buffer.byteLength(run.response.context.join('\n')), run.result.bytes)
  const card = gen.eligible.find(r => r.ref.endsWith('knowledge:0'))
  return { ...run, comparisons, relations:card.decidedIn }
}

for (const linked of [true,false]) for (const reverse of [false,true]) {
  const axis = (linked ? 'successor' : 'direct') + (reverse ? ' reversed' : ' forward')
  const run = change => trial(linked, reverse, change)
  for (const [name, change] of [
    ['a stronger independent minute', { free:.236 }],
    ['a weak current decision', { current:.199999 }],
    ['a tied current decision', { rival:.234180 }],
    ['a stronger competing decision', { rival:.236 }],
    ['a stronger competing card', { note:.21 }],
    ['a close card with insufficient title score', { note:.185, proof:{ score:.36, others:[.31] } }],
    ['an unrelated title with matching summary', { unrelated:true }],
  ]) test(axis + ' rejects ' + name, async () => {
    const hit = await run(change)
    assert.deepEqual(hit.result.refs, [])
    if (change.proof) assert.equal(hit.trace.model.comparison.reason, 'heading_floor')
    else assert.equal(hit.comparisons, 0)
  })

  test(axis + ' confirms exactly the original pair and keeps the current obligation', async () => {
    for (const change of [{}, { note:.185, proof:{ score:.4, others:[.375], margin:.025, alignment:.1 } }]) {
      const hit = await run(change)
      assert.deepEqual(hit.result.refs, pair)
      assert.equal(hit.comparisons, 1)
      assert.equal(hit.trace.model.selection, 'cross_language_scoped_subject')
      assert.equal(hit.trace.model.comparison.required, true)
      assert.equal(hit.trace.model.comparison.accepted, true)
      assert.deepEqual(hit.result.decisions.map(d => d.required), [linked, false])
      assert.deepEqual((await run({ ...change, budget:hit.result.bytes - 1 })).result.refs, [])
    }
  })

  test(axis + ' preserves the original single-item, same-pair and full title vetoes', async () => {
    for (const change of [{ first:.469999 }, { current:.26, samePair:true }, { limit:1 },
      { proof:null }, { proof:{ alignment:null } }, { proof:{ alignment:.099999 } },
      { proof:{ margin:-.05 } }, { proof:{ margin:.024999 } }, { proof:{ others:[.526874] } }])
      assert.deepEqual((await run(change)).result.refs, [], JSON.stringify(change))
    const tied = await run({ third:true, note:.185, proof:{ others:[.35,.35] } })
    assert.deepEqual(tied.result.refs, [])
    assert.equal(tied.trace.model.comparison.reason, 'unrelated_runner_up')
  })

  test(axis + ' requires each explicit card work link to agree with its unique title tag', async () => {
    const card = linkedWorkIds => ({ linkedWorkIds, sourceReferences:[file] })
    for (const change of [
      { card:card(['work:1']) },
      { card:card(['work:0', 'work:1']) },
      { otherCard:card(['work:0']) },
      { otherCard:card(['work:0', 'work:1']) },
    ]) {
      const hit = await run(change)
      assert.deepEqual(hit.result.refs, [], JSON.stringify(change))
      assert.deepEqual(hit.trace.model.selected, [])
      assert.deepEqual(hit.relations, [])
      assert.equal(hit.comparisons, 0)
    }
    for (const change of [
      {},
      { card:card([]), otherCard:card([]) },
      { card:card(['work:0']), otherCard:card(['work:1']) },
    ]) {
      const hit = await run(change)
      assert.deepEqual(hit.result.refs, pair)
      assert.deepEqual(hit.result.decisions.map(d => d.required), [linked, false])
      assert.equal(hit.comparisons, 1)
      assert.deepEqual(hit.relations, [])
    }
  })

  test(axis + ' accepts file provenance and preserves all decision and non-file vetoes', async () => {
    const ok = await run({ card:{ sourceReferences:[file] } })
    assert.deepEqual(ok.relations, [])
    assert.deepEqual(ok.result.refs, pair)
    for (const [card, expected] of [
      [{ sourceReferences:[file], linkedDecisionIds:[typed] }, [typed]],
      [{ sourceReferences:[file,'urn:note:source'] }, ['urn:note:source']],
      [{ sourceReferences:['https://example.org/record',file] }, ['https://example.org/record']],
      [{ sourceReferences:[file,pair[0]] }, [pair[0]]],
      [{ scope:'user', sourceReferences:[file] }, []],
      [{ subject:'归档凭据', sourceReferences:[file] }, []],
    ]) {
      const rejected = await run({ card })
      assert.deepEqual(rejected.relations, expected)
      assert.deepEqual(rejected.result.refs, [])
      assert.equal(rejected.comparisons, 0)
    }
  })
}

test('native metadata keeps typed links local to the engine', () => {
  const { note } = group(0, false, { card:{ linkedWorkIds:['work:1'] } })
  const { candidates } = assemble({ projectId }, 'sample', [], [], {
    project:{ records:[{ metadata:note }] }, user:{ records:[] },
  })
  assert.deepEqual(candidates[0].linkedWorkIds, ['work:1'])
  const wire = modelInput({ trace_id:'sample', slot:'R', input_text:query,
    as_of:'2026-01-01T00:00:00Z', candidates })
  assert.deepEqual(Object.keys(wire.candidates[0]).sort(), ['ref','revision','status','text'])
})

for (const budget of [310,1600]) for (const reverse of [false,true]) {
  test('scoped subject controls at budget ' + budget + ' reverse=' + reverse, async () => {
    for (const linked of [true,false]) {
      const positive = { budget, card:{ linkedWorkIds:['work:0'], sourceReferences:[file] } }
      const hit = await trial(linked,reverse,positive)
      assert.deepEqual(hit.result.refs,pair)
      assert(hit.result.bytes <= budget)
      // Preserve all competing objects and scores. Vary just one binding,
      // comparison or provenance field at a time.
      for (const change of [
        { otherCard:{ linkedWorkIds:['work:0'] } },
        { card:{ ...positive.card, scope:'user' } },
        { card:{ ...positive.card, linkedWorkIds:['work:missing'] } },
        { card:{ ...positive.card, linkedDecisionIds:[typed] } },
        { unrelated:true }, { proof:{ alignment:.09 } }, { proof:null },
        { rival:.234180 }, { proof:{ margin:0 } },
      ]) {
        const rejected = await trial(linked,reverse,{ ...positive,...change })
        assert.deepEqual(rejected.result.refs,[],JSON.stringify(change))
      }
    }
  })
}
