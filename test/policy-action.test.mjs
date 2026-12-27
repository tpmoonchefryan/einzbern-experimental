// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performPolicyAction } from '../engine/operations.mjs'
import { inspectDecision } from '../engine/policy-action.mjs'

const old = 'minutes:old#D1', middle = 'minutes:middle#D2', current = 'minutes:current#D1'
const head = 'a'.repeat(64), changed = 'b'.repeat(64)

function fixture() {
  const binding = { workspaceId:'isolated-library', projectId:'isolated-project', headEventHash:head }
  const rows = new Map()
  for (const [ref, status, next, value] of [[old,'obsolete',middle,'old'],
    [middle,'obsolete',current,'middle'], [current,'valid',null,'current']]) {
    const [id, number] = ref.split('#D')
    rows.set(ref, { ref, ok:true, kind:'minutes', record:{ id, projectId:binding.projectId,
      decisions:[{ number:Number(number), status, text:JSON.stringify({ value }),
        ...(next ? { supersededBy:{ decision:next, status:'valid' } } : {}) }] } })
  }
  const effects = [], reads = []
  const library = {
    workspaceId:binding.workspaceId, projectId:binding.projectId,
    async native() {
      return { ...binding, schemaVersion:'tcrn.recall-candidates.v1',
        governanceReview:{ targetProjectId:binding.projectId, reasonCode:'NO_TARGETED_DECISIONS', references:[] } }
    },
    async invoke(verb, args, user) {
      assert.equal(verb, 'recall-read')
      assert.equal(user, true)
      assert.deepEqual(args.slice(-2), ['--full', 'true'])
      const ref = args[args.indexOf('--refs') + 1]
      reads.push(ref)
      return { ...binding, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full:true,
        records:[structuredClone(rows.get(ref) ?? { ref, ok:false })] }
    },
  }
  const request = { refs:[old], expectedHead:head, at:'2026-12-27T00:00:00Z', action:{ value:'current' } }
  const adapters = {
    authorize:() => true,
    validate:({ decisions, action }) => ({ conflicts:[],
      satisfied:decisions.every(d => JSON.parse(d.text).value === action.value) }),
    compareAndAct:async act => {
      if (binding.headEventHash !== act.binding.headEventHash) return { committed:false }
      effects.push(structuredClone(act.action))
      return { committed:true, binding:{ ...binding }, actionSha256:act.actionSha256 }
    },
  }
  return { binding, rows, reads, effects, library, request, adapters }
}

test('a final action uses the original text of the authorized live successor', async () => {
  const f = fixture()
  const receipt = await performPolicyAction(f.library, f.request, f.adapters)
  assert.deepEqual(f.reads, [old,middle,current])
  assert.deepEqual(f.effects, [{ value:'current' }])
  assert.equal(receipt.status, 'executed')
  assert.equal(receipt.decisions[0].ref, current)
  assert.deepEqual(receipt.decisions[0].chain.map(row => row.state), ['obsolete','obsolete','valid'])
  assert(!JSON.stringify(receipt).includes('{"value":"current"}'))
})

test('old values, missing constraint proof, conflicts and lost permission never reach the action', async () => {
  for (const kind of ['old','missing','conflict','read-denied','act-denied','revoked']) {
    const f = fixture()
    if (kind === 'old') f.request.action.value = 'old'
    if (kind === 'missing') f.adapters.validate = () => ({ satisfied:true })
    if (kind === 'conflict') f.adapters.validate = () => ({ satisfied:true, conflicts:['two_current_rules'] })
    if (kind.endsWith('-denied')) f.adapters.authorize = ({ stage }) => stage !== kind.split('-')[0]
    if (kind === 'revoked') f.adapters.validate = () => {
      f.adapters.authorize = () => false
      return { satisfied:true, conflicts:[] }
    }
    await assert.rejects(performPolicyAction(f.library, f.request, f.adapters), /policy_/)
    assert.deepEqual(f.effects, [], kind)
  }
})

test('do not trust a successor envelope, missing body, withdrawal, cycle, or another project', async () => {
  for (const kind of ['missing','withdrawn','cycle','foreign','empty','unknown','duplicate','live-pointer']) {
    const f = fixture(), row = f.rows.get(current)
    if (kind === 'missing') f.rows.get(old).record.decisions[0].supersededBy = null
    if (kind === 'withdrawn') row.record.decisions[0].status = 'withdrawn'
    if (kind === 'cycle') f.rows.get(middle).record.decisions[0].supersededBy.decision = old
    if (kind === 'foreign') row.record.projectId = 'another-project'
    if (kind === 'empty') row.record.decisions[0].text = ''
    if (kind === 'unknown') row.record.decisions[0].status = 'unknown'
    if (kind === 'duplicate') row.record.decisions.push(row.record.decisions[0])
    if (kind === 'live-pointer') row.record.decisions[0].supersededBy = { decision:old }
    await assert.rejects(performPolicyAction(f.library, f.request, f.adapters), /policy_/)
    assert.deepEqual(f.effects, [], kind)
  }
  const f = fixture()
  f.rows.get(old).status = 'valid'
  assert.equal(inspectDecision(f.rows.get(old), true).state, 'obsolete')
})

test('recheck before the effect, and delegate the final compare to the host action boundary', async () => {
  for (const at of ['during-read','after-validation','at-effect']) {
    const f = fixture()
    if (at === 'during-read') {
      const read = f.library.invoke
      f.library.invoke = async (...args) => {
        const result = await read(...args)
        result.headEventHash = changed
        return result
      }
    }
    if (at === 'after-validation') f.adapters.validate = () => {
      f.binding.headEventHash = changed
      return { satisfied:true, conflicts:[] }
    }
    if (at === 'at-effect') {
      const act = f.adapters.compareAndAct
      f.adapters.compareAndAct = async input => {
        f.binding.headEventHash = changed
        return act(input)
      }
    }
    await assert.rejects(performPolicyAction(f.library, f.request, f.adapters), /policy_(snapshot_changed|action_not_committed)/)
    assert.deepEqual(f.effects, [], at)
  }
})

test('a real action needs a host adapter and an exact, unambiguous source set', async () => {
  const f = fixture()
  for (const refs of [[],[old,old],['minutes:old'],['minutes:old#D0']])
    await assert.rejects(performPolicyAction(f.library, { ...f.request, refs }, f.adapters), /policy_references_invalid/)
  await assert.rejects(performPolicyAction(f.library, f.request, {}), /policy_action_adapter_missing/)
  assert.deepEqual(f.effects, [])
})

test('reject a conflicting response project or a malformed successor before any host effect', async () => {
  for (const kind of ['native','native-recheck','read','malformed-successor','omitted-project']) {
    const f = fixture()
    let checks = 0
    for (const method of ['native','invoke']) {
      const original = f.library[method]
      f.library[method] = async (...args) => {
        const answer = await original(...args)
        if (method === 'native') checks++
        if (kind === 'omitted-project') delete answer.projectId
        if (method === 'invoke' && kind === 'read' || method === 'native' &&
          (kind === 'native' || kind === 'native-recheck' && checks === 2)) answer.projectId = 'another-project'
        return answer
      }
    }
    if (kind === 'malformed-successor')
      f.rows.get(current).record.decisions[0].supersededBy = { decision:'not-a-reference' }
    const result = performPolicyAction(f.library, f.request, f.adapters)
    if (kind === 'omitted-project') {
      assert.equal((await result).status,'executed')
      assert.equal(f.effects.length,1)
    } else {
      await assert.rejects(result,/policy_(scope_mismatch|snapshot_changed|readback_invalid)/)
      assert.equal(f.effects.length,0)
    }
  }
})
