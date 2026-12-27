// SPDX-License-Identifier: Apache-2.0
// Authority comes from an engine read, never a model's successor prediction.
import { createHash } from 'node:crypto'
import { requireValue } from '../runtime/contract.mjs'

const reference = /^(minutes:[a-z0-9][a-z0-9._-]*)#D([1-9]\d*)$/u
const digest = text => createHash('sha256').update(text).digest('hex')

export function decisionReference(ref) {
  const match = typeof ref === 'string' && reference.exec(ref)
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null
  return { id:match[1], number:Number(match[2]) }
}

// The envelope status and a successor pointer are not the target clause state.
// The returned body is private call data; callers must not put it in telemetry.
export function inspectDecision(row, full = false) {
  if (row?.ok === false) return { state:'unavailable', siblingHistory:0 }
  const target = decisionReference(row?.ref)
  if (!target || row?.ok !== true || row.kind !== 'minutes' ||
      row.record?.id !== target.id || !Array.isArray(row.record.decisions))
    return { state:'malformed', siblingHistory:0 }
  let clause
  let siblingHistory = 0
  const numbers = new Set()
  for (const item of row.record.decisions) {
    if (!Number.isSafeInteger(item?.number) || item.number < 1 || numbers.has(item.number))
      return { state:'malformed', siblingHistory }
    numbers.add(item.number)
    if (!['valid', 'obsolete', 'withdrawn'].includes(item.status))
      return { state:'malformed', siblingHistory }
    if (item.number === target.number) clause = item
    else {
      if (!full) return { state:'malformed', siblingHistory }
      if (item.status !== 'valid') siblingHistory++
    }
  }
  if (!clause) return { state:'unavailable', siblingHistory }
  if (typeof clause.text !== 'string' || !clause.text.trim())
    return { state:'malformed', siblingHistory }
  // A malformed pointer must not disappear into the 'no successor' case.
  if (clause.status === 'valid' && clause.supersededBy != null && !decisionReference(clause.supersededBy.decision))
    return { state:'malformed', siblingHistory }
  const next = clause.supersededBy?.decision
  return { state:clause.status, clause, siblingHistory, bodySha256:digest(clause.text),
    successor:decisionReference(next) ? next : null }
}

export function policyBinding(library, headEventHash) {
  requireValue(typeof library.workspaceId === 'string' && library.workspaceId &&
    typeof library.projectId === 'string' && library.projectId &&
    typeof headEventHash === 'string' && /^[a-f0-9]{64}$/u.test(headEventHash), 'policy_binding_invalid')
  return Object.freeze({ workspaceId:library.workspaceId, projectId:library.projectId, headEventHash })
}

export function samePolicyBinding(actual, expected) {
  return actual?.workspaceId === expected.workspaceId && actual?.projectId === expected.projectId &&
    actual?.headEventHash === expected.headEventHash
}

// All I/O is supplied by the installed-engine adapter in operations.mjs.
// authorize must approve every read and every eventual action separately.
export async function resolvePolicyDecision(ref, binding, { read, authorize }) {
  requireValue(decisionReference(ref), 'policy_reference_invalid')
  requireValue(typeof read === 'function' && typeof authorize === 'function', 'policy_authority_missing')
  const chain = []
  const visited = new Set()
  let current = ref
  for (;;) {
    requireValue(!visited.has(current), 'policy_successor_cycle')
    requireValue(visited.size < 64, 'policy_successor_limit')
    visited.add(current)
    requireValue(await authorize({ stage:'read', ref:current, binding:{ ...binding } }) === true, 'policy_read_denied')
    const response = await read(current)
    requireValue(response?.schemaVersion === 'tcrn.recall-read.v1' &&
      response.reasonCode === 'RECALL_READ_READY' && response.workspaceId === binding.workspaceId &&
      response.headEventHash === binding.headEventHash, 'policy_snapshot_changed')
    requireValue(Array.isArray(response.records) && response.records.length === 1 &&
      response.records[0]?.ref === current && typeof response.full === 'boolean', 'policy_readback_invalid')
    const row = response.records[0]
    const item = inspectDecision(row, response.full)
    requireValue(item.state !== 'unavailable', 'policy_record_unavailable')
    requireValue(item.state !== 'malformed', 'policy_readback_invalid')
    requireValue(row.record.projectId === binding.projectId &&
      (response.projectId === undefined || response.projectId === binding.projectId), 'policy_scope_mismatch')
    chain.push({ ref:current, state:item.state, bodySha256:item.bodySha256 })
    if (item.state === 'withdrawn') requireValue(false, 'policy_withdrawn')
    if (item.state === 'obsolete') {
      requireValue(item.successor, 'policy_successor_missing')
      current = item.successor
      continue
    }
    requireValue(!item.successor, 'policy_successor_conflict')
    const decision = { requestedRef:ref, ref:current, text:item.clause.text, bodySha256:item.bodySha256,
      clause:structuredClone(item.clause), chain }
    requireValue(await authorize({ stage:'act', ref:current, binding:{ ...binding }, decision:structuredClone(decision) }) === true,
      'policy_action_denied')
    return decision
  }
}
