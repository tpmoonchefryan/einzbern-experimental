// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'
import { policyBinding, resolvePolicyDecision } from '../engine/policy-action.mjs'

const projectId = 'project:synthetic-policy', workspaceId = 'workspace:synthetic-policy'
const headEventHash = 'a'.repeat(64)
const retired = 'minutes:retired#D1', current = 'minutes:current#D1'
const pool = [
  { kind:'work', ref:'work:synthetic', key:'LAB-TICKET-0', title:'Current process',
    recordKind:'Initiative', decidedIn:['minutes:retired'] },
  { kind:'minutes', ref:retired, key:'OLD-PROCESS', title:'Retired process',
    status:'obsolete', successor:current },
  { kind:'minutes', ref:current, key:'NEW-PROCESS', title:'Current approved process' },
].map(row => ({ status:'valid', revision:'1', text:row.title, ...row }))
const model = { readPolicy:'fusion', projected:async () => ({ ranked:[], abstain:true,
  reason_code:'NO_TERM_SUPPORT', cross_language:[] }) }

test('R selection reaches the action guard through same-head current body and separate permissions', async () => {
  const generation = prepare({ pool, projectId, workspaceId,
    header:{ headEventHash, perPromptBytes:1600 } }, () => true)
  const output = await decide(generation, model,
    { slot:'R', query:'Review ' + retired, limit:3, at:'2026-12-27T00:00:00Z' })
  assert.deepEqual(output.result.refs, [current])
  assert.equal(output.response.headEventHash, headEventHash)
  const binding = policyBinding({ workspaceId, projectId }, output.response.headEventHash)
  const record = { ref:current, kind:'minutes', ok:true,
    record:{ id:'minutes:current', projectId, decisions:[{ number:1, status:'valid', text:'Use the approved limit of seven.' }] } }
  const response = { schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY',
    workspaceId, headEventHash, full:false, records:[record] }
  const stages = []
  const options = { read:async ref => { assert.equal(ref, current); return response },
    authorize:async request => { stages.push(request.stage); return true } }
  const selected = await resolvePolicyDecision(output.result.refs[0], binding, options)
  assert.equal(selected.ref, current)
  assert.equal(selected.text, record.record.decisions[0].text)
  assert.deepEqual(stages, ['read', 'act'])
  assert(!selected.chain.some(row => row.ref === retired))
  for (const [change, reason] of [
    [{ headEventHash:'b'.repeat(64) }, 'policy_snapshot_changed'],
    [{ records:[{ ...record, record:{ ...record.record, projectId:'project:other' } }] }, 'policy_scope_mismatch'],
    [{ records:[{ ...record, record:{ ...record.record,
      decisions:[{ number:1, status:'withdrawn', text:'Withdrawn.' }] } }] }, 'policy_withdrawn'],
  ]) {
    await assert.rejects(resolvePolicyDecision(current, binding,
      { ...options, read:async () => ({ ...response, ...change }) }), new RegExp(reason))
  }
  await assert.rejects(resolvePolicyDecision(current, binding,
    { ...options, authorize:async request => request.stage === 'read' }), /policy_action_denied/u)
})
