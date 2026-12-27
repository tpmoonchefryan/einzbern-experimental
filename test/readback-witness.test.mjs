// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readableRefs, readbackWitness, readbackEvidence, compareReadbacks } from '../eval/readback-witness.mjs'

const id = 'minutes:' + '0'.repeat(24)
const key = 'knowledge:' + '1'.repeat(24)
const head = { workspaceId:'isolated-library', headEventHash:'a'.repeat(64), version:10 }
const live = { number:2, status:'valid', text:'Still applicable', supersedes:[id + '#D1'] }
const old = { number:1, status:'obsolete', text:'Historical wording',
  supersededBy:{ status:'valid', decision:id + '#D2' } }
const entry = (number, decisions) => ({ ref:id + (number ? '#D' + number : ''),
  ok:true, kind:'minutes', record:{ id, decisions } })
const body = 'Test-only body'
const card = { ref:key, ok:true, kind:'card', record:{ id:key, body,
  bodySha256:createHash('sha256').update(body).digest('hex') } }

function probe(rows, { read, context, request, candidate } = {}) {
  const refs = rows.map(r => r.ref)
  const view = { ...head, schemaVersion:'tcrn.recall-candidates.v1', ...candidate,
    context:context ?? ['work · work:ignored', ...refs.map(ref => 'title · ' + ref)] }
  const reply = { ...head, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY',
    full:false, records:rows, ...read }
  const receipt = readbackWitness(view, request ?? refs, reply)
  for (const value of [id, key, head.workspaceId, head.headEventHash, live.text, body])
    assert(!JSON.stringify(receipt).includes(value))
  return receipt
}

test('inspect the requested decision, never its envelope, successor or unrelated history', () => {
  const retired = entry(1, [old])
  assert.equal(retired.status, undefined)
  assert.equal(probe([retired]).reason, 'obsolete_decision')
  assert.equal(probe([{ ...retired, status:'valid' }]).obsolete, 1)
  assert(probe([entry(2,[live])]).verified)
  const history = probe([entry(2,[old,live])], { read:{ full:true } })
  assert(history.verified)
  assert.deepEqual([history.siblingHistory, history.obsolete, history.current], [1,0,1])
  assert.equal(probe([entry(1,[old,live])], { read:{ full:true } }).reason, 'obsolete_decision')
  assert.equal(probe([entry(null,[old,live])], { read:{ full:true } }).reason, 'obsolete_decision')
  assert.equal(probe([entry(null,[])]).reason, 'unavailable')
  const { status, ...implicit } = live
  assert(probe([entry(null,[implicit])]).verified)
  assert.equal(probe([entry(2,[implicit])]).reason, 'malformed_record')
  assert.equal(probe([entry(null,[implicit])], { read:{ full:true } }).reason, 'malformed_record')
  for (const decisions of [[live,live], [old], [{ ...live, status:'other' }], [{ ...live, number:0 }], [], null])
    assert(!probe([entry(2,decisions)]).verified)
})

test('check identities, order, every requested result and the previous head', () => {
  const rows = [entry(2,[live]),card]
  assert.deepEqual(readableRefs({ context:['x · work:excluded','x · '+key,'x · user/'+key] }), [key,'user/'+key])
  const ok = probe(rows)
  assert(ok.verified)
  assert.deepEqual([ok.current,ok.cards,ok.received], [1,1,2])
  assert(probe([{ ...card, ref:'user/'+key }]).verified)
  assert.equal(probe([...rows,entry(1,[old])]).reason, 'obsolete_decision')
  for (const read of [{ workspaceId:'wrong' }, { version:11 }, { headEventHash:'new' }])
    assert.equal(probe(rows,{ read }).reason, 'scope_or_head_changed')
  for (const read of [{ records:rows.toReversed() }, { records:[rows[0]] }, { records:[card,card] }])
    assert.equal(probe(rows,{ read }).reason, 'record_mismatch')
  for (const read of [{ reasonCode:'FAILED' }, { records:null }, { schemaVersion:'other' }])
    assert.equal(probe(rows,{ read }).reason, 'invalid_readback')
  assert.equal(probe(rows,{ request:[key] }).reason, 'request_mismatch')
  assert.equal(probe(rows,{ context:['x · '+key] }).reason, 'request_mismatch')
  assert.equal(probe([card,card]).reason, 'request_mismatch')
  assert.equal(probe([{ ...card, ok:false }]).reason, 'unavailable')
  for (const record of [{ ...card.record, id:'foreign' }, { ...card.record, body:'Changed' }, null])
    assert.equal(probe([{ ...card, record }]).reason, 'malformed_record')
  const six = Array.from({ length:6 }, (_, i) => entry(i + 1,[{ ...live, number:i + 1 }]))
  assert.equal(probe(six, { context:[...six,card].map(r => 'title · ' + r.ref) }).reason, 'only_first_six')
})

test('nine target outcomes retain separate evidence and the same result after process restart', () => {
  const withoutSuccessor = { ...old, supersededBy:null }
  const fixtures = [
    [entry(2,[live]),false,'verified',0],
    [{ ...entry(1,[old]), status:'valid' },false,'obsolete_decision',0],
    [entry(2,[old,live]),true,'verified',0],
    [entry(1,[old,live]),true,'obsolete_decision',0],
    [entry(null,[old,live]),true,'obsolete_decision',0],
    [{ ...entry(2,[live]), ok:false },false,'unavailable',0],
    [entry(1,[withoutSuccessor]),false,'obsolete_decision',1],
    [entry(2,[{ ...live, status:'withdrawn' }]),false,'withdrawn_decision',0],
    [entry(2,[{ ...live, text:'' }]),false,'malformed_record',0],
  ]
  for (const [row, full, reason, missingSuccessor] of fixtures) {
    const refs = [row.ref]
    const candidate = { ...head, schemaVersion:'tcrn.recall-candidates.v1', context:['Title · '+row.ref] }
    const response = { ...head, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full, records:[row] }
    const first = readbackEvidence(candidate, refs, response)
    assert.equal(first.witness.reason, reason)
    assert.equal(first.witness.missingSuccessor, missingSuccessor)
    assert(!JSON.stringify(first).includes(live.text))
    const cold = JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',
      "import {readFileSync} from 'node:fs'; import {readbackEvidence} from './eval/readback-witness.mjs'; " +
      "const {candidate,refs,response}=JSON.parse(readFileSync(0,'utf8')); " +
      "console.log(JSON.stringify(readbackEvidence(candidate,refs,response,{phase:'cold'})))"],
    { cwd:new URL('..', import.meta.url), input:JSON.stringify({ candidate,refs,response }), encoding:'utf8' }))
    assert.deepEqual({ ...cold, phase:'first' }, first)
    assert.equal(compareReadbacks(first,cold).verified, first.witness.verified)
  }
})

test('a cold body change and wrong head never inherit a first read success', () => {
  const row = entry(2,[live]), refs = [row.ref]
  const candidate = { ...head, schemaVersion:'tcrn.recall-candidates.v1', context:['Title · '+row.ref] }
  const response = { ...head, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full:false, records:[row] }
  const first = readbackEvidence(candidate,refs,response)
  const other = structuredClone(response)
  other.records[0].record.decisions[0].text = 'Different body'
  assert.equal(compareReadbacks(first,readbackEvidence(candidate,refs,other)).reason, 'target_or_body_changed')
  assert.equal(compareReadbacks(first).reason, 'repeat_read_missing')
  assert.equal(readbackEvidence(candidate,refs,{ ...response, headEventHash:'b'.repeat(64) }).witness.reason,
    'scope_or_head_changed')
  assert.equal(readbackEvidence(candidate,refs,response,{ commandStatus:1 }).targets[0].state, 'command_failed')
})
