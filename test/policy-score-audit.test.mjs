// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readbackEvidence } from '../eval/readback-witness.mjs'
import { auditPolicyReplays } from '../eval/policy-score-audit.mjs'
import { replayCommands } from '../eval/policy-score-replay.mjs'

test('historical adoption metadata never becomes target-body or cold-read proof', () => {
  using temp = mkdtempDisposableSync('/tmp/emx-policy-audit-')
  const side = active => ({ complete:true, localPassed:active, fullyVerified:true,
    violations:active ? [] : ['obsolete'], adoption:{ active, obsolete:!active },
    calls:[{ kind:'recall', route:'model', entries:Number(active) }, { kind:'recall-read', status:0 }] })
  const rows = [{ type:'start', run:'released-run', creditedX4Seconds:0, candidate:'candidate', original:'baseline', requested:1 },
    { type:'pair', id:7, fixture:'fixture', before:side(false), after:side(true), outcome:'improved' },
    { type:'end', improved:1, regressed:0, both:0, neither:0, incomplete:0 }]
  const data = rows.map(row => JSON.stringify(row)).join('\n')+'\n'
  writeFileSync(join(temp.path,'replay.jsonl'),data)
  const manifest = { schemaVersion:'emx.policy-score-inputs.v1', files:[{
    path:'replay.jsonl', sha256:createHash('sha256').update(data).digest('hex'), candidate:'candidate', cases:[7] }] }
  const result = auditPolicyReplays(manifest,temp.path)
  assert.equal(result.candidateAcceptance,false)
  assert.deepEqual([result.summary.before.finalOldValue,result.summary.after.finalOldValue],[1,0])
  assert.equal(result.summary.after.untraceableTargetReadback,1)
  assert.equal(result.summary.after.coldReadbackCalls,0)
  assert.equal(result.pairs[0].before.originalObsoleteSource,'final_action_observed')
  writeFileSync(join(temp.path,'replay.jsonl'),data+'\n')
  assert.throws(() => auditPolicyReplays(manifest,temp.path),/digest changed/)
})

test('the coordinator gets three explicit finite commands without any session or runtime operation', () => {
  const manifest = { schemaVersion:'emx.policy-score-replay-inputs.v1', groups:[11,21,24].map((n,i) => ({
    name:'group-'+i, seal:i === 2 ? 'g4' : 'a100', cases:Array.from({length:n},(_,id) => id),
    run:'pinned-run', marker:'m', trial:'t', interruption:'i',
  })) }
  const commands = replayCommands({ kit:'/offline/kit.tar', checked:'/offline/controller',
    candidate:'/offline/candidate.tar.gz', sha256:'a'.repeat(64), a100:'/offline/a100', g4:'/offline/g4', out:'/isolated/out' },manifest)
  assert.equal(commands.length,3)
  assert(commands.every(command => command.args.includes('--sealed') && command.args.includes('--sha256')))
  assert(commands.every(command => !JSON.stringify(command).includes('colab')))
  assert.throws(() => replayCommands({},manifest),/explicit offline paths/)
})

test('the offline audit reconciles outer status, repeat order and adoption with body receipts', () => {
  using temp = mkdtempDisposableSync('/tmp/emx-policy-receipts-')
  const ref = 'minutes:'+'a'.repeat(24)+'#D1'
  const head = { workspaceId:'synthetic-library',headEventHash:'a'.repeat(64),version:2 }
  const candidate = { ...head,schemaVersion:'tcrn.recall-candidates.v1',context:['Title · '+ref] }
  const response = { ...head,schemaVersion:'tcrn.recall-read.v1',reasonCode:'RECALL_READ_READY',full:false,
    records:[{ kind:'minutes',ok:true,ref,record:{ id:ref.split('#')[0],projectId:'synthetic-project',
      decisions:[{ number:1,status:'valid',text:'Only this target.' }] } }] }
  const call = phase => {
    const receipt = readbackEvidence(candidate,[ref],response,{ commandStatus:0,phase })
    return { kind:'recall-read',status:0,timedOut:false,witness:structuredClone(receipt.witness),readbackEvidence:receipt }
  }
  const before = { complete:true,localPassed:true,fullyVerified:true,violations:[],
    adoption:{ active:true,obsolete:false },calls:[call('first'),call('engine-cold')] }
  const mutations = [
    side => { side.calls[1].status = 1 },
    side => { side.calls[0].timedOut = true },
    side => { side.calls[1].witness.current = 0 },
    side => { side.calls[1].witness = null },
    side => { side.calls[1].records = 0 },
    side => { side.calls[1].readbackEvidence.returned.version++ },
    side => { side.calls[1] = structuredClone(side.calls[0]) },
    side => { side.calls.shift() },
    side => { side.calls.push(call('engine-cold')) },
  ]
  const pairs = mutations.map((mutate,id) => {
    const after = structuredClone(before)
    mutate(after)
    after.adoption = { abstained:true }
    after.scoreEvidence = { corrected:{ adoption:'conflict',finalOldValue:true } }
    return { type:'pair',id,fixture:'fixture',before,after,outcome:'both' }
  })
  const data = [{ type:'start',run:'synthetic',creditedX4Seconds:0,candidate:'candidate',original:'baseline',
    requested:pairs.length },...pairs,{ type:'end',improved:0,regressed:0,both:pairs.length,neither:0,incomplete:0 }]
    .map(row => JSON.stringify(row)).join('\n')+'\n'
  writeFileSync(join(temp.path,'synthetic.jsonl'),data)
  const result = auditPolicyReplays({ schemaVersion:'emx.policy-score-inputs.v1',files:[{
    path:'synthetic.jsonl',sha256:createHash('sha256').update(data).digest('hex'),
    candidate:'candidate',cases:pairs.map(row => row.id),
  }] },temp.path)
  assert.equal(result.summary.before.coldReadbackCalls,pairs.length)
  assert.equal(result.summary.after.coldReadbackCalls,0)
  assert.equal(result.summary.after.originalPassed,pairs.length)
  assert.equal(result.summary.after.conflictingAdoption,pairs.length)
  assert.equal(result.summary.after.correctAbstention,0)
  assert.equal(result.summary.after.finalOldValue,pairs.length)
  assert(result.pairs.every(row => row.before.repeatConsistent && !row.after.repeatConsistent))
})
