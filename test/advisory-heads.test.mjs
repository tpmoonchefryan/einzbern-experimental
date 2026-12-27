// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adviceScope, assessInterval, auditSuggestion, observeHead, summarizeAudits, summarizeIntervals } from '../eval/advisory-heads.mjs'

const heads = new Map(['a','b','c','d'].map(k => [k,k]))
const call = (before, head, after, valid = true, validRefs = true) => assessInterval({
  head, valid, ms:22, interval:{ before:{ ms:11, head:before }, after:{ ms:12, head:after }, totalMs:45 },
}, heads, validRefs)

test('independent proof needs the same library and project on both sides', async () => {
  const headEventHash = '1'.repeat(64)
  const scope = { projectId:'expected', workspaceId:'library:lab' }
  const read = async (projectId, change) => observeHead(async () => ({
    body:{ ...scope, headEventHash, projectId }, ...change,
  }), scope)
  assert.equal((await read('expected')).head, headEventHash)
  assert.equal((await read('foreign')).error, 'scope')
  for (const workspaceId of [undefined, '', 'library:other']) {
    const body = { projectId:'expected', workspaceId, headEventHash }
    assert.equal((await read('expected', { body })).error, 'scope')
    assert.equal((await observeHead(async () => ({ body }), null)).error, 'scope')
  }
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
  const row = (first, repeat) => ({ ms:22, checked:repeat && { evidence:'verified',ms:22 },
    interval:{ first, repeat, elapsedMs:repeat ? 144 : 45 } })
  const same = call('b','b','b')
  const group = [row(same),row(call('a','b','c'),same),row(call('a','b','c')),
    row(call('b','a','c'),same),row(call('a','a','b',false),same),row(same,call('a','b','a'))]
  assert.deepEqual(summarizeIntervals(group), { total:6, first:{ verified:2,changed:2,mismatch:1,invalid:1 },
    repeat:{ verified:3,mismatch:1 }, rechecked:4, verified:2, failed:4, readbacks:20,
    p95FirstMs:45, p95ActiveMs:90, p95ElapsedMs:144 })
  assert.equal(summarizeIntervals([{}]), undefined)
  for (const bad of [{}, { ...group[0], ms:1 }, { ...group[1], checked:null },
    { ms:22, interval:{ first:same, elapsedMs:0 } }])
    assert.throws(() => summarizeIntervals([group[0], bad]))
})

test('each logical W draft has a terminal receipt and only its final compliant read-only recheck is queued', () => {
  const verified = { evidence:'verified', status:0, reason:'ok', contentCorrect:true }
  const changed = { ...verified, evidence:'changed' }
  const make = (attempts, id='one', kind='minutes') => auditSuggestion({ id, kind, attempts })
  const good = make([changed, changed, verified])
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
    [{ evidence:'mismatch' }, 'wrong_head'],
    [{ evidence:'mismatch', headMismatch:false, contentCorrect:false }, 'content_error'],
    [{ evidence:'missing' }, 'unverifiable'],
    [{ evidence:'invalid' }, 'unverifiable'],
  ]) {
    const first = { ...verified, ...edit }
    const report = make([first, verified])
    assert.equal(report.terminal, terminal)
    assert.equal(report.enqueue, false)
    assert.equal(report.selectedAttempt, null)
    assert.deepEqual(report.first, { ...first, attempt:1, result:terminal })
  }
  assert.equal(make([changed]).terminal, 'cross_write_pending')
  assert.equal(make([changed, changed]).enqueue, false)
  assert.throws(() => make([changed, changed, changed, verified]))
  const report = summarizeAudits([good, make([{ ...verified, status:1 }], 'two', 'card')])
  assert.deepEqual(report, { logicalDrafts:2, commands:4, readOnlyRechecks:2, actualWrites:0, queued:1,
    byKind:{ minutes:{ verified:1 }, card:{ execution_failed:1 } } })
  assert.throws(() => summarizeAudits([good, good]))
  assert.equal(make([{ ...verified, evidence:'invalid', contentCorrect:false }]).terminal, 'unverifiable')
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
