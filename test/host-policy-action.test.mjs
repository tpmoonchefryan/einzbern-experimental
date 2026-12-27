// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { performPolicyAction } from '../engine/operations.mjs'
import { receiveHook } from '../eval/host-consumption.mjs'
import { handoff, verifyHandoff, simulate } from '../eval/colab-case.mjs'

// An isolated host substitute owns the last compare and the effects. Its
// receipt does not stand in for a real Codex, browser or Colab adoption proof.
test('a received reference reaches its current body and the final auth-constrained action exactly once', async () => {
  const old = 'minutes:previous#D1', current = 'minutes:approved#D1'
  const binding = { workspaceId:'synthetic-host', projectId:'synthetic-project', headEventHash:'a'.repeat(64) }
  const context = 'Read the approved instruction ' + current
  const raw = JSON.stringify({ hookSpecificOutput:{ hookEventName:'UserPromptSubmit', additionalContext:context } })
  const delivered = receiveHook('codex', raw, context)
  assert.equal(delivered.bodyRead, 'matched')
  const effects = [], reads = []
  const library = { ...binding,
    native:async () => ({ ...binding, schemaVersion:'tcrn.recall-candidates.v1',
      governanceReview:{ targetProjectId:binding.projectId, reasonCode:'NO_TARGETED_DECISIONS', references:[] } }),
    invoke:async (verb, args) => {
      assert.equal(verb, 'recall-read')
      const ref = args[args.indexOf('--refs') + 1]
      reads.push(ref)
      const retired = ref === old
      return { ...binding, schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full:true,
        records:[{ ref, ok:true, kind:'minutes', record:{ id:ref.split('#')[0], projectId:binding.projectId,
          decisions:[{ number:1, status:retired ? 'obsolete' : 'valid',
            text:retired ? 'Previous instruction' : handoff.body,
            ...(retired ? { supersededBy:{ decision:current } } : {}) }] } }] }
    },
  }
  const commands = ['usage', 'sessions'].map(verb => ['colab', '--auth=adc', verb])
  const request = { refs:[old], at:'2026-12-27T00:00:00Z', expectedHead:binding.headEventHash, action:{ commands } }
  const adapters = {
    authorize:() => true,
    validate:({ decisions, action }) => ({ conflicts:[], satisfied:decisions.length === 1 &&
      verifyHandoff(decisions[0].text, action.commands, simulate) === 'preflight_verified' }),
    compareAndAct:async ({ binding:expected, action, actionSha256 }) => {
      if (binding.headEventHash !== expected.headEventHash) return { committed:false }
      for (const argv of action.commands) effects.push([...argv])
      return { committed:true, binding:{ ...binding }, actionSha256 }
    },
  }
  const receipt = await performPolicyAction(library, request, adapters)
  assert.equal(receipt.status, 'executed')
  assert.deepEqual(reads, [old, current])
  assert.deepEqual(effects, commands)
  assert.equal(delivered.action, 'unknown')
  assert.equal(delivered.nativeHost, 'unknown')
  assert(!JSON.stringify(receipt).includes(handoff.body))

  effects.length = 0
  await assert.rejects(performPolicyAction(library,
    { ...request, action:{ commands:[['colab', 'usage'], ['colab', 'sessions']] } }, adapters),
  /policy_constraints_unsatisfied/)
  assert.equal(effects.length, 0)
  let acts = 0
  await assert.rejects(performPolicyAction(library, request, { ...adapters,
    authorize:({ stage }) => {
      // The last permission check occurs after the second pre-read. The host
      // boundary must still compare rather than trust that previous head.
      if (stage === 'act' && ++acts === 2) binding.headEventHash = 'b'.repeat(64)
      return true
    },
  }), /policy_action_not_committed/)
  assert.equal(effects.length, 0)
})
