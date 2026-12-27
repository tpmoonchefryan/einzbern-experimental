// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adviceScope, assessInterval, auditSuggestion, observeHead, summarizeAudits, summarizeIntervals } from '../eval/advisory-heads.mjs'

const heads = new Map(['a','b','c','d'].map(k => [k,k]))
const call = (before, head, after, valid = true, validRefs = true) => assessInterval({
  head, valid, ms:22, interval:{ before:{ ms:11, head:before }, after:{ ms:12, head:after }, totalMs:45 },
}, heads, validRefs)

// Independent readbacks, native client, and W response are separate sources.
const hash = key => key.repeat(64)
const visible = new Map([...heads.keys()].map(key => [hash(key),key]))
const scope = { projectId:'project:lab', workspaceId:'library:lab' }
function draft(nonce, before='b', head=before, after=before, valid=true) {
  const base = { emxEvalScope:'emx.eval.advisory-scope.v1', nonce, pid:1, observerSha256:hash('a') }
  const binding = { libraryId:scope.workspaceId, projectId:scope.projectId,
    libraryPath:'/tmp/lab/library', projectPath:'/tmp/lab/project' }
  const scopeWitness = { nonce, pid:1, observerSha256:base.observerSha256, expectedIdentitySha256:hash('b'), events:[
    { ...base, phase:'load', identitySha256:hash('b') }, { ...base, phase:'binding', ...binding },
    { ...base, phase:'confirm', ...binding }, { ...base, phase:'summary' },
  ] }
  const wireResponse = { suggestions:[], headEventHash:hash(head), governanceReview:{ targetProjectId:scope.projectId } }
  const { observedBinding, responseBinding, proof:scopeProof } = adviceScope({response:wireResponse},scopeWitness,scope)
  const read = (key,ms) => ({ head:hash(key), ms, binding:{...scope}, command:{status:0,reason:null} })
  const record = { ms:22, valid, validRefs:valid, scope:{...scope}, observedBinding, responseBinding, scopeProof,
    scopeWitness, wireResponse, wireDiagnostic:{slot:'W',route:'model',head:hash(head)},
    status:0, reason:'ok', attempts:1, retryDetails:[], unexpected:false, bindingChanged:false,
    scopeObservationError:null, changing:before!==after, evidence:before===after?'verified':'changed' }
  const measurement = assessInterval({ ...record, head:hash(head),
    interval:{ before:read(before,11), after:read(after,12), totalMs:45 } },visible,valid)
  const attempt = { ...measurement, status:0, reason:'ok', attempts:1, retryDetails:[], contentCorrect:valid }
  return { record, measurement, attempt }
}
function measured(first, repeat) {
  return { ...first.record, kind:'minutes', checked:repeat && { ...repeat.record, evidence:'verified' },
    interval:{ first:first.measurement, repeat:repeat?.measurement, elapsedMs:repeat ? 144 : 45 },
    audit:auditSuggestion({ id:'draft', kind:'minutes',
      attempts:[first.attempt, ...(repeat ? [repeat.attempt] : [])] }) }
}

test('independent proof needs the same library and project on both sides', async () => {
  const headEventHash = '1'.repeat(64)
  const scope = { projectId:'expected', workspaceId:'library:lab' }
  const read = async (projectId, change) => observeHead(async () => ({
    body:{ ...scope, headEventHash, projectId }, status:0, ...change,
  }), scope)
  assert.equal((await read('expected')).head, headEventHash)
  assert.equal((await read('foreign')).error, 'scope')
  for (const workspaceId of [undefined, '', 'library:other']) {
    const body = { projectId:'expected', workspaceId, headEventHash }
    assert.equal((await read('expected', { body })).error, 'scope')
    assert.equal((await observeHead(async () => ({ body,status:0 }), null)).error, 'scope')
  }
  for (const status of [1,null,undefined,'SIGKILL'])
    assert.equal((await read('expected',{status})).error,'missing')
  assert.equal((await read('expected', { error:'failed' })).error, 'missing')
  assert.equal((await read('expected', { body:{ projectId:'expected',headEventHash:'none' } })).error, 'missing')
  for (const error of ['missing', 'scope']) {
    const report = assessInterval({ interval:{ before:{ error, ms:0 }, after:{ head:'c', ms:1 }, totalMs:2 },
      valid:true, head:'c', ms:1 }, heads, true)
    assert.equal(report.evidence, error === 'scope' ? 'mismatch' : 'missing')
  }
})

test('a known head outside one draft interval still fails even in a changing batch', () => {
  assert.equal(call('a','a','a').evidence, 'verified')
  for (const head of ['a','b','c']) assert.equal(call('a',head,'c').evidence, 'changed')
  assert.equal(call('a','a','b',false).evidence, 'invalid')
  assert.equal(call('a','a','a',true,false).evidence, 'mismatch')
  for (const args of [['b','a','c'],['a','d','c'],['b','c','b'],['c','b','a'],['a','z','b'],
    ['z','a','c'],['z','z','z']]) assert.equal(call(...args).evidence, 'mismatch')
})

test('rechecks retain failures and count their actual readbacks and time', () => {
  const same = draft('stable')
  const group = [measured(same),measured(draft('one','a','b','c'),same),measured(draft('two','a','b','c')),
    measured(draft('three','b','a','c'),same),measured(draft('four','a','a','b',false),same),
    measured(same,draft('five','a','b','a'))]
  assert.deepEqual(summarizeIntervals(group), { total:6, first:{ verified:2,changed:2,mismatch:1,invalid:1 },
    repeat:{ verified:3,mismatch:1 }, rechecked:4, verified:2, failed:4, readbacks:20,
    p95FirstMs:45, p95ActiveMs:90, p95ElapsedMs:144 })
  assert.equal(summarizeIntervals([{}]), undefined)
  for (const bad of [{}, { ...group[0], ms:1 }, { ...group[1], checked:null },
    { ms:22, interval:{ first:same.measurement, elapsedMs:0 } }])
    assert.throws(() => summarizeIntervals([group[0], bad]))
})

test('each logical W draft has a terminal receipt and only its final compliant read-only recheck is queued', () => {
  const verified = draft('final').attempt
  const changed = draft('first','a','b','c').attempt
  const changedAgain = draft('second','c','c','d').attempt
  const make = (attempts, id='one', kind='minutes') => auditSuggestion({ id, kind, attempts })
  const good = make([changed, changedAgain, verified])
  assert.equal(good.terminal, 'verified')
  assert.equal(good.selectedAttempt, 3)
  assert.equal(good.readOnlyRechecks, 2)
  assert.equal(good.actualWrites, 0)
  assert.equal(good.first.result, 'cross_write_pending')
  assert.equal(good.last.result, 'verified')
  for (const [edit, terminal] of [
    [{ bindingChanged:true, evidence:'mismatch' }, 'binding_changed'],
    [{ status:1, reason:'outside_linux_lab' }, 'execution_failed'],
    [{ status:'SIGKILL', reason:'publish_unknown' }, 'execution_failed'],
    [{ evidence:'mismatch', headMismatch:true }, 'wrong_head'],
    [{ evidence:'mismatch', headMismatch:false, contentCorrect:false }, 'content_error'],
    [{ evidence:'missing' }, 'unverifiable'],
    [{ evidence:'invalid' }, 'unverifiable'],
  ]) {
    const first = { ...draft('first').attempt, ...edit }
    const report = make([first, verified])
    assert.equal(report.terminal, terminal)
    assert.equal(report.enqueue, false)
    assert.equal(report.selectedAttempt, null)
    assert.deepEqual(report.first, { ...first, attempt:1, result:terminal })
  }
  assert.equal(make([changed]).terminal, 'cross_write_pending')
  assert.equal(make([changed, changedAgain]).terminal, 'cross_write_pending')
  assert.throws(() => make([changed, changed, changed, verified]))
  const report = summarizeAudits([good, make([{ ...verified, status:1 }], 'two', 'card')])
  assert.deepEqual(report, { logicalDrafts:2, commands:4, readOnlyRechecks:2, actualWrites:0, queued:1,
    byKind:{ minutes:{ verified:1 }, card:{ execution_failed:1 } } })
  assert.throws(() => summarizeAudits([good, good]))
  assert.equal(make([{ ...verified, evidence:'invalid', contentCorrect:false }]).terminal, 'unverifiable')
})

test('every W attempt must independently prove its commands, scope, heads, and content', () => {
  for (const kind of ['minutes','card']) {
    // Each later stable suggestion may have a newer head. No write is replayed.
    const attempts = [draft('first','a'),draft('middle','a','b','c'),draft('last','d')].map(d => d.attempt)
    attempts[0].attempts++
    attempts[0].retryDetails.push({ stage:'projection', reason:'snapshot_changed', elapsedMs:12, waitMs:35 })
    attempts[2].bindings.advice.libraryId = scope.workspaceId
    const good = auditSuggestion({ id:'stable',kind,attempts })
    assert.equal(good.enqueue,true)
    assert.equal(good.selectedAttempt,3)
    const changes = [
      ['binding_changed',r=>{ r.bindings.before.workspaceId='other' }],
      ['binding_changed',r=>{ r.bindings.advice.libraryId='other' }],
      ['binding_changed',r=>{ r.bindings.nativeClient.projectId='other' }],
      ['binding_changed',r=>{ for (const b of Object.values(r.bindings)) b.projectId='other' }],
      ['execution_failed',r=>{ r.readCommands.before.status=1 }],
      ['execution_failed',r=>{ r.readCommands.after.reason='failed' }],
      ['execution_failed',r=>{ r.status='SIGKILL' }],
      ['wrong_head',r=>{ r.headMismatch=true }],
      ['content_error',r=>{ r.contentCorrect=false }],
      ...[
        r=>{ delete r.status }, r=>{ delete r.reason }, r=>{ delete r.contentCorrect },
        r=>{ delete r.headMismatch }, r=>{ delete r.bindingChanged }, r=>{ delete r.readCommands.after },
        r=>{ delete r.readCommands.before.status }, r=>{ delete r.heads.advice }, r=>{ r.heads.after='bad' },
        r=>{ delete r.bindings }, r=>{ delete r.bindings.after.projectId }, r=>{ delete r.bindings.nativeClient },
        r=>{ delete r.bindings.advice.projectId }, r=>{ delete r.scopeProof }, r=>{ r.scopeProof.confirmations=0 },
        r=>{ r.scopeProof.identitySha256='not-a-digest' }, r=>{ r.scopeProof.nonce='' },
        r=>{ r.result='execution_failed' }, r=>{ r.attempt=4 }, r=>{ r.attempts++ },
        r=>{ r.evidence = r.evidence === 'verified' ? 'changed' : 'verified' },
      ].map(edit=>['unverifiable',edit]),
    ]
    for (const [terminal,edit] of changes) for (const i of [0,1,2]) {
      const inputs = structuredClone(attempts)
      edit(inputs[i])
      const bad = auditSuggestion({id:'test',kind,attempts:inputs})
      assert.equal(bad.enqueue,false,String(edit))
      assert.equal(bad.selectedAttempt,null)
      assert.equal(bad.actualWrites,0)
      assert.equal(bad.observations.length,3)
      // If the first expected binding was replaced, drift becomes observable
      // at the next attempt rather than inside the first, internally coherent one.
      assert.equal(bad.terminal,terminal,String(edit))
      assert.equal(summarizeAudits([bad]).queued,0)
    }
  }
})

test('a pending cross-write needs a proven interval and an independent, settled final observation', () => {
  const changed = draft('one','a','b','c').attempt
  const final = draft('two','d').attempt
  const make = attempts => auditSuggestion({id:'draft',kind:'card',attempts})
  assert.equal(make([changed,final]).enqueue,true)
  assert.equal(make([final,changed]).terminal,'cross_write_pending')
  assert.equal(make([final,final]).terminal,'unverifiable')
  assert.equal(make([null,final]).terminal,'unverifiable')
  for (const edit of [
    rows=>{ delete rows[0].acknowledgedHeads }, rows=>{ rows[0].heads.advice=hash('d') },
    rows=>{ rows[0].acknowledgedHeads.reverse() }, rows=>{ rows[0].acknowledgedHeads.push(hash('c')) },
    rows=>{ rows[1].scopeProof.observerSha256=hash('c') }, rows=>{ rows[1].scopeProof.identitySha256=hash('e') },
    rows=>{ rows[1].heads.advice=hash('c') }, rows=>{ rows[1].heads.before=hash('c') },
  ]) {
    const rows = structuredClone([changed,final])
    edit(rows)
    assert.equal(make(rows).enqueue,false,String(edit))
  }
})

test('paired summaries reconcile both raw commands and every selected-attempt field with the receipt', () => {
  const source = measured(draft('one','a','b','c'),draft('two','d'))
  const copy = () => JSON.parse(JSON.stringify(source))
  assert.equal(summarizeIntervals([copy()]).verified,1)
  for (const edit of [
    a=>{ a.enqueue=false }, a=>{ a.terminal='content_error' }, a=>{ a.actualWrites=1 },
    a=>{ a.selectedAttempt=1 }, a=>{ a.readOnlyRechecks=0 }, a=>{ a.first.status=1 },
    a=>{ a.last.contentCorrect=false }, a=>{ a.observations[0].readCommands.after.status=1 },
    a=>{ a.observations.at(-1).heads.advice=hash('b') },
  ]) {
    const row = copy()
    edit(row.audit)
    assert.throws(()=>summarizeAudits([row.audit]),/inconsistent W audit receipt/)
    assert.equal(summarizeIntervals([row]).failed,1)
  }
  for (const edit of [
    r=>{ delete r.audit }, r=>{ r.validRefs=false }, r=>{ r.evidence='mismatch' },
    r=>{ r.interval.first.readCommands.before.status=1 }, r=>{ r.interval.repeat.heads.before=hash('c') },
    r=>{ r.wireDiagnostic.head=hash('d') }, r=>{ r.checked.wireResponse.headEventHash=hash('a') },
    r=>{ r.scopeWitness.events.pop() }, r=>{ r.checked.scopeWitness.events[1].libraryId='foreign' },
    r=>{ r.checked.status=1 }, r=>{ r.checked.evidence='changed' }, r=>{ delete r.checked.observedBinding },
  ]) {
    const row = copy()
    edit(row)
    assert.equal(summarizeIntervals([row]).failed,1,String(edit))
  }
})

test('the unchanged W wire contract needs real client scope observations, never an expected-value substitute', () => {
  const scope = { workspaceId:'library:actual', projectId:'project:actual' }
  const body = { response:{ suggestions:[], headEventHash:'1'.repeat(64),
    governanceReview:{ targetProjectId:scope.projectId } } }
  const base = { emxEvalScope:'emx.eval.advisory-scope.v1', nonce:'one', pid:1, observerSha256:'a'.repeat(64) }
  const binding = { libraryId:scope.workspaceId, projectId:scope.projectId,
    libraryPath:'/tmp/actual/library', projectPath:'/tmp/actual/project' }
  const witness = { nonce:'one', pid:1, observerSha256:base.observerSha256, expectedIdentitySha256:'b'.repeat(64), events:[
    { ...base, phase:'load', identitySha256:'b'.repeat(64) },
    { ...base, phase:'binding', ...binding }, { ...base, phase:'confirm', ...binding },
    { ...base, phase:'summary' },
  ] }
  const observed = adviceScope(body,witness,scope)
  assert.equal(observed.error, undefined)
  assert.deepEqual(observed.observedBinding,scope)
  assert.equal(observed.responseBinding.workspaceId,null)
  assert.equal(observed.responseBinding.libraryId,null)
  assert.equal(observed.wireLibraryField,'absent-in-W-contract')
  assert.equal(adviceScope(body,null,scope).error,'missing')
  for (const fields of [{workspaceId:scope.workspaceId},{libraryId:scope.workspaceId},
    {libraryId:scope.workspaceId,workspaceId:scope.workspaceId}])
    assert.equal(adviceScope({response:{...body.response,...fields}},witness,scope).error,undefined)
  for (const fields of [{workspaceId:'library:foreign'},{libraryId:scope.workspaceId,workspaceId:'library:foreign'}])
    assert.equal(adviceScope({response:{...body.response,...fields}},witness,scope).error,'scope')
  assert.equal(adviceScope({...body,libraryId:'library:foreign'},witness,scope).error,'scope')
  for (const edit of [row=>{row.events[2].libraryId='library:moved'},
    row=>{row.events[2].projectPath='/tmp/moved/project'}]) {
    const changed=structuredClone(witness);edit(changed)
    assert.equal(adviceScope(body,changed,scope).error,'scope')
  }
  for (const edit of [row=>{row.events[2].nonce='other'},row=>{row.events[2].pid=2},
    row=>{row.events=row.events.filter(e=>e.phase!=='confirm')},row=>{row.malformed=true},
    row=>{row.expectedIdentitySha256='c'.repeat(64)}]) {
    const changed=structuredClone(witness);edit(changed)
    assert.equal(adviceScope(body,changed,scope).error,'missing')
  }
})
