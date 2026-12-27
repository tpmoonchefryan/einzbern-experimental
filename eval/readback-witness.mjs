// SPDX-License-Identifier: Apache-2.0
// Match the references actually requested by the sealed laboratory caller.
// The counter receipt excludes text, identities, hashes and model values.
// Explicit offline evidence below has its own scoped, body-free contract.
import { countReferences } from '../traces/reference-counts.mjs'
import { decisionReference, inspectDecision } from '../engine/policy-action.mjs'
import { isDeepStrictEqual } from 'node:util'

const minute = /^(minutes:[a-f0-9]{24})(?:#D([1-9]\d*))?$/u
const card = /^(?:user\/)?(knowledge:[a-f0-9]{24})$/u

export function readableRefs(candidate) {
  if (!Array.isArray(candidate?.context)) return []
  return candidate.context.map(line => typeof line === 'string' ? line.split(' · ').at(-1).trim() : '')
    .filter(key => /^(?:minutes:|(?:user\/)?knowledge:)/u.test(key))
}

export function readbackWitness(candidate, refs, response) {
  const delivered = readableRefs(candidate)
  const tally = { delivered:delivered.length, requested:Array.isArray(refs) ? refs.length : 0,
    received:0, current:0, obsolete:0, withdrawn:0, missingSuccessor:0,
    siblingHistory:0, cards:0, unavailable:0, malformed:0 }
  const finish = reason => ({ ...tally, reason, verified:reason === 'verified' })
  if (!Array.isArray(refs) || !refs.length || refs.length !== Math.min(delivered.length, 6) ||
      new Set(refs).size !== refs.length || !refs.every((ref, i) => ref === delivered[i] &&
        (minute.test(ref) || card.test(ref)))) return finish('request_mismatch')
  if (candidate?.schemaVersion !== 'tcrn.recall-candidates.v1' ||
      response?.schemaVersion !== 'tcrn.recall-read.v1' || response.reasonCode !== 'RECALL_READ_READY' ||
      !Array.isArray(response.records) || typeof response.full !== 'boolean') return finish('invalid_readback')
  if (!candidate.workspaceId || !candidate.headEventHash ||
      candidate.workspaceId !== response.workspaceId || candidate.headEventHash !== response.headEventHash ||
      !Number.isSafeInteger(candidate.version) || candidate.version !== response.version)
    return finish('scope_or_head_changed')
  tally.received = response.records.length
  if (tally.received !== refs.length || refs.some((key, i) => response.records[i]?.ref !== key))
    return finish('record_mismatch')

  Object.assign(tally, countReferences(response.records, response.full))
  for (const row of response.records) {
    if (!decisionReference(row?.ref)) continue
    const previous = countReferences([row], response.full)
    for (const field of ['current', 'obsolete', 'siblingHistory', 'unavailable', 'malformed'])
      tally[field] -= previous[field]
    const item = inspectDecision(row, response.full)
    tally.siblingHistory += item.siblingHistory
    if (item.state === 'valid') tally.current++
    if (item.state === 'obsolete') tally.obsolete++
    if (item.state === 'unavailable') tally.unavailable++
    if (item.state === 'malformed') tally.malformed++
    if (item.state === 'obsolete' && !item.successor) tally.missingSuccessor++
    if (item.state === 'withdrawn') tally.withdrawn++
  }
  if (tally.malformed) return finish('malformed_record')
  if (tally.withdrawn) return finish('withdrawn_decision')
  if (tally.obsolete) return finish('obsolete_decision')
  if (tally.unavailable) return finish('unavailable')
  if (tally.delivered > tally.requested) return finish('only_first_six')
  return finish('verified')
}

// Explicit offline evaluation evidence, not a trace or telemetry receipt.
// Bind targets and body digests without retaining the retrieved body itself.
export function readbackEvidence(candidate, refs, response, { commandStatus = 0, phase = 'first' } = {}) {
  const witness = readbackWitness(candidate, refs, commandStatus === 0 ? response : undefined)
  const binding = value => ({ workspaceId:value?.workspaceId ?? null,
    headEventHash:value?.headEventHash ?? null, version:value?.version ?? null })
  const targets = (Array.isArray(refs) ? refs : []).map((ref, index) => {
    const row = response?.records?.[index]
    let item = { state:'unavailable' }
    if (row?.ref === ref) {
      if (decisionReference(ref)) item = inspectDecision(row, response.full)
      else {
        const counts = countReferences([row], response.full)
        item = { state:counts.malformed ? 'malformed' : counts.unavailable ? 'unavailable' :
          counts.obsolete ? 'obsolete' : row.kind === 'card' ? 'card' : 'valid',
        siblingHistory:counts.siblingHistory, bodySha256:counts.cards ? row.record.bodySha256 : null }
      }
    }
    return { ref, state:commandStatus === 0 ? item.state : 'command_failed',
      bodySha256:item.bodySha256 ?? null, siblingHistory:item.siblingHistory ?? 0,
      successorState:item.state === 'obsolete' ? item.successor ? 'unverified' : 'absent' : 'not_applicable',
      legacyEnvelopeObsolete:row?.status === 'obsolete' }
  })
  return { schemaVersion:'emx.readback-evidence.v1', phase, commandStatus,
    expected:binding(candidate), returned:binding(response), witness, targets }
}

export function compareReadbacks(first, repeated) {
  if (!first || !repeated) return { verified:false, reason:!first ? 'first_read_missing' : 'repeat_read_missing' }
  if (!first.witness?.verified || !repeated.witness?.verified) return { verified:false, reason:'readback_unverified' }
  if (!isDeepStrictEqual(first.expected, repeated.expected)) return { verified:false, reason:'snapshot_changed' }
  const same = isDeepStrictEqual(first.targets, repeated.targets)
  return { verified:same, reason:same ? 'consistent' : 'target_or_body_changed' }
}
