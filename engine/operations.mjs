import { snapshot, recheck, verifyReview } from './library.mjs'
import { opaque } from '../traces/store.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { createHash } from 'node:crypto'
import { decisionReference, policyBinding, resolvePolicyDecision, samePolicyBinding } from './policy-action.mjs'

export async function readDelivered(library, history, ref, at) {
  const original = history[0].payload
  const head = history.find(item => item.kind === 'pack')?.payload.head
  const emitted = history.find(item => item.kind === 'emit')?.payload
  requireValue(original.source === 'engine' && original.project === opaque(library.projectId) &&
    emitted?.status === 'sent' && emitted.refs.includes(ref), 'not_delivered_here')
  const native = await library.native('EMX-R-scope-check', at)
  await verifyReview(library, native, at)
  requireValue(native.headEventHash === head, 'snapshot_changed')
  const response = await library.invoke('recall-read', ['--at', at, '--refs', ref], true)
  requireValue(response.workspaceId === library.workspaceId && response.headEventHash === head,
    'snapshot_changed')
  requireValue(response.reasonCode === 'RECALL_READ_READY' && response.records?.length === 1 &&
    response.records[0].ref === ref && response.records[0].ok === true, 'record_unavailable')
  return response
}

// This does not create an engine writer or replay a write. A host must supply
// compareAndAct at its actual action boundary. It must compare the binding and
// action digest atomically with the effect, and must not retry an uncertain act.
export async function performPolicyAction(library, request, adapters) {
  const binding = policyBinding(library, request?.expectedHead)
  requireValue(Array.isArray(request.refs) && request.refs.length > 0 && request.refs.length <= 64 &&
    request.refs.every(decisionReference) && new Set(request.refs).size === request.refs.length,
  'policy_references_invalid')
  requireValue(typeof request.at === 'string' && Number.isFinite(Date.parse(request.at)) &&
    request.action && typeof request.action === 'object' && !Array.isArray(request.action), 'policy_action_invalid')
  requireValue(typeof adapters?.authorize === 'function' && typeof adapters.validate === 'function' &&
    typeof adapters.compareAndAct === 'function', 'policy_action_adapter_missing')
  const { refs, at, action } = structuredClone(request)
  const actionSha256 = createHash('sha256').update(JSON.stringify(action)).digest('hex')
  const checkHead = async () => {
    const response = await library.native('EMX-policy-action-scope-check', at)
    await verifyReview(library, response, at)
    requireValue(samePolicyBinding(policyBinding(library, response.headEventHash), binding) &&
      response.workspaceId === binding.workspaceId &&
      (response.projectId === undefined || response.projectId === binding.projectId), 'policy_snapshot_changed')
  }
  await checkHead()
  const resolved = []
  for (const ref of refs) resolved.push(await resolvePolicyDecision(ref, binding, {
    authorize:adapters.authorize,
    read:target => library.invoke('recall-read', ['--at', at, '--refs', target, '--full', 'true'], true),
  }))
  const decisions = [...new Map(resolved.map(item => [item.ref, item])).values()]
  const validation = await adapters.validate({ binding:structuredClone(binding),
    decisions:structuredClone(decisions), action:structuredClone(action) })
  requireValue(Array.isArray(validation?.conflicts), 'policy_constraints_unverified')
  requireValue(validation.conflicts.length === 0, 'policy_constraint_conflict')
  requireValue(validation.satisfied === true, 'policy_constraints_unsatisfied')
  await checkHead()
  for (const decision of decisions)
    requireValue(await adapters.authorize({ stage:'act', ref:decision.ref,
      binding:{ ...binding }, decision:structuredClone(decision) }) === true,
      'policy_action_denied')
  const result = await adapters.compareAndAct({ binding:structuredClone(binding), actionSha256,
    decisions:structuredClone(decisions), action:structuredClone(action) })
  requireValue(result?.committed !== false, 'policy_action_not_committed')
  requireValue(result?.committed === true && samePolicyBinding(result.binding, binding) &&
    result.actionSha256 === actionSha256, 'policy_action_unconfirmed')
  return { schemaVersion:'emx.policy-action.v1', status:'executed', binding, actionSha256,
    resolutions:resolved.map(({ requestedRef, ref, chain }) => ({ requestedRef, ref, chain })),
    decisions:decisions.map(({ ref, bodySha256, chain }) => ({ ref, bodySha256, chain })), result }
}

// A warmup is not a user decision or a labelled training example.
export async function prime(library, runtime, at) {
  const query = 'EMX-index-warmup'
  const native = await library.native(query, at)
  const data = await snapshot(library, native, at)
  const report = { coverage: data.coverage, head: data.head }
  for (const slot of ['R', 'W']) {
    const candidates = data.candidates.filter(c => c.status === 'valid' &&
      (slot === 'R' || c.kind === 'minutes' || (c.kind === 'card' && c.scope !== 'user')))
    const model = runtime.model(slot, 'lora', { scope: library.workspaceId + '/' + library.projectId })
    const { indexed, encoded, index_id, elapsed_ms } = await model.infer({
      trace_id: 'prime-' + slot, slot, candidates, input_text: query, as_of: at,
    })
    report[slot] = { indexed, encoded, index_id, elapsed_ms }
  }
  requireValue(!(await recheck(library, data, query, at)).changed, 'snapshot_changed')
  return report
}
