// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readableRefs, readbackWitness, readbackEvidence, compareReadbacks, verifiedReadback } from '../eval/readback-witness.mjs'

const id = 'minutes:' + '0'.repeat(24)
const key = 'knowledge:' + '1'.repeat(24)
const projectId = 'project:fixture'
const firstCall = { phase:'first', commandStatus:0 }
const repeatCall = { phase:'cold', commandStatus:0 }
const head = { workspaceId:'isolated-library', headEventHash:'a'.repeat(64), version:10 }
const live = { number:2, status:'valid', text:'Still applicable', supersedes:[id + '#D1'] }
const old = { number:1, status:'obsolete', text:'Historical wording',
  supersededBy:{ status:'valid', decision:id + '#D2' } }
const entry = (number, decisions) => ({ ref:id + (number ? '#D' + number : ''),
  ok:true, kind:'minutes', record:{ id, projectId, decisions } })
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
  assert(probe([{ ...card, ref:'user/'+key, record:{ ...card.record, scope:'user' } }]).verified)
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
    const first = readbackEvidence(candidate, refs, response, firstCall)
    assert.equal(first.witness.reason, reason)
    assert.equal(first.witness.missingSuccessor, missingSuccessor)
    assert(!JSON.stringify(first).includes(live.text))
    const cold = JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',
      "import {readFileSync} from 'node:fs'; import {readbackEvidence} from './eval/readback-witness.mjs'; " +
      "const {candidate,refs,response}=JSON.parse(readFileSync(0,'utf8')); " +
      "console.log(JSON.stringify(readbackEvidence(candidate,refs,response,{phase:'cold',commandStatus:0})))"],
    { cwd:new URL('..', import.meta.url), input:JSON.stringify({ candidate,refs,response }), encoding:'utf8' }))
    assert.notEqual(cold.evidenceSha256, first.evidenceSha256)
    assert.deepEqual({ ...cold, phase:'first', evidenceSha256:first.evidenceSha256 }, first)
    assert.equal(compareReadbacks(first,cold).verified, first.witness.verified)
  }
})

test('a cold body change and wrong head never inherit a first read success', () => {
  const row = entry(2,[live]), refs = [row.ref]
  const candidate = { ...head, schemaVersion:'tcrn.recall-candidates.v1', context:['Title · '+row.ref] }
  const response = { ...head, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full:false, records:[row] }
  const first = readbackEvidence(candidate,refs,response,firstCall)
  const other = structuredClone(response)
  other.records[0].record.decisions[0].text = 'Different body'
  assert.equal(compareReadbacks(first,readbackEvidence(candidate,refs,other,repeatCall)).reason, 'target_or_body_changed')
  assert.equal(compareReadbacks(first).reason, 'repeat_read_missing')
  assert.equal(readbackEvidence(candidate,refs,{ ...response, headEventHash:'b'.repeat(64) }, firstCall).witness.reason,
    'scope_or_head_changed')
  assert.equal(readbackEvidence(candidate,refs,response,{ commandStatus:1 }).targets[0].state, 'command_failed')
})

function pair(rows, full = false) {
  const refs = rows.map(row => row.ref)
  const candidate = { ...head, schemaVersion:'tcrn.recall-candidates.v1', context:refs.map(ref => 'Title · '+ref) }
  const response = { ...head, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full, records:rows }
  const read = (reply = response, options = repeatCall, view = candidate) =>
    readbackEvidence(view, refs, reply, options)
  return { read, candidate, response, first:read(response, firstCall) }
}

test('bind every whole-minute clause and reject a missing or different target project', () => {
  const other = { number:7, text:'Other decision', status:'valid' }
  const whole = entry(null,[live,other])
  const { first, read, response } = pair([whole],true)
  assert(verifiedReadback(first))
  assert.equal(first.targets[0].clauseCount,2)
  assert.equal(first.witness.current,2)
  assert(!JSON.stringify(first).includes(other.text))
  assert(compareReadbacks(first,read()).verified)
  for (const decisions of [[live], [live,{ ...other, text:'changed' }], [live,{ ...other, number:8 }],
    [live,{ ...other, text:' ' }], [live,{ ...other, status:'withdrawn' }], [live,old], [live,live]]) {
    const repeated = read({ ...response, records:[entry(null,decisions)] })
    assert(!compareReadbacks(first,repeated).verified)
  }
  const narrow = entry(null,[live,other].map(({ number, text }) => ({ number,text })))
  assert(compareReadbacks(first,read({ ...response, full:false, records:[narrow] })).verified)
  assert(!probe([entry(null,[{ ...live, text:' ' }])]).verified)
  for (const row of [whole,entry(2,[live]),{ ...card, record:{ ...card.record, projectId } }]) {
    const x = pair([row],true)
    for (const projectId of ['',null,'project:different']) {
      const projected = { ...row, record:{ ...row.record, projectId } }
      assert(!compareReadbacks(x.first,x.read({ ...x.response, records:[projected] })).verified)
      assert(!x.read({ ...x.response,records:[projected] },repeatCall,
        { ...x.candidate, projectId:'project:fixture' }).witness.verified)
    }
  }
})

test('narrow and full target agree across separate unrelated history and native user cards', () => {
  const row = entry(2,[live])
  const x = pair([row])
  const expanded = entry(2,[old,live,{ number:3,status:'valid' }])
  const second = x.read({ ...x.response,full:true,records:[{ ...expanded,status:'obsolete' }] })
  assert.equal(second.witness.siblingHistory,1)
  assert.equal(second.witness.obsolete,0)
  assert(compareReadbacks(x.first,second).verified)
  assert(!x.read({ ...x.response,records:[expanded] }).witness.verified)
  const data = { ...card.record, schemaVersion:'tcrn.knowledge-body-read.v1', explicit:true,
    revision:1, freshness:'fresh' }
  for (const user of [false,true]) {
    const native = { ...card, ref:user ? 'user/'+key : key, record:{ ...data,...user ? {scope:'user'} : {} } }
    const f = pair([native])
    assert(verifiedReadback(f.first))
    for (const patch of [{ scope:user ? 'project' : 'user' },{ versions:[] },{ explicit:false },
      { revision:2 },{ body:'changed' },{ body:' ',bodySha256:createHash('sha256').update(' ').digest('hex') }]) {
      const changed = f.read({ ...f.response, records:[{ ...native,record:{ ...native.record,...patch } }] })
      assert(!compareReadbacks(f.first,changed).verified)
    }
  }
})

test('a verified counter alone, a relabelled receipt and a changed command cannot certify a second call', () => {
  const x = pair([entry(2,[live]),card])
  for (const phase of ['engine-cold','cold','harness-repeat']) {
    const second = x.read(x.response,{ phase,commandStatus:0 })
    assert(compareReadbacks(x.first,second).verified)
    assert(verifiedReadback(Object.fromEntries(Object.entries(second).reverse())))
    assert(!compareReadbacks(second,second).verified)
    assert(!compareReadbacks(x.first,{ ...x.first,phase }).verified)
  }
  for (const options of [{}, { phase:'first' }, { commandStatus:0 }, { phase:'unknown',commandStatus:0 },
    ...[false,null,'0',1].map(commandStatus => ({ phase:'cold',commandStatus }))]) {
    const bad = x.read(x.response,options)
    assert(!bad.witness.verified)
    assert(!compareReadbacks(x.first,bad).verified)
  }
  assert(!compareReadbacks(x.first,x.first).verified)
  for (const patch of [{ workspaceId:'foreign' }, { kind:'work' }, { supersededBy:null }]) {
    const changed = structuredClone(x.response)
    if (Object.hasOwn(patch,'supersededBy')) changed.records[0].record.decisions[0].supersededBy = { decision:id+'#D1' }
    else Object.assign(changed.records[0].record,patch)
    assert(!x.read(changed).witness.verified)
  }
  assert(!x.read({ ...x.response,ok:false }).witness.verified)
  for (const change of [r=>{ r.commandStatus = 1 }, r=>{ r.returned.version++ },
    r=>{ r.expected.headEventHash = r.returned.headEventHash = '0'.repeat(64) },
    r=>{ r.returned.workspaceId = 'other' }, r=>{ r.witness.verified = 'true' },
    r=>{ r.witness.current++ }, r=>{ r.targets.reverse() }, r=>{ r.targets.length = 0 },
    r=>{ r.targets[0].state = 'withdrawn' }, r=>{ r.targets[0].projectId = null },
    r=>{ delete r.targets[1].bodySha256 }, r=>{ delete r.evidenceSha256 }]) {
    const repeated = x.read()
    change(repeated)
    assert(!verifiedReadback(repeated))
    assert(!compareReadbacks(x.first,repeated).verified)
  }
  for (const invalid of [{ version:-1 },{ version:'10' },{ workspaceId:' ' },{ headEventHash:'bad' }]) {
    const result = x.read({ ...x.response,...invalid },repeatCall,{ ...x.candidate,...invalid })
    assert(!result.witness.verified)
  }
})
