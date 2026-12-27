// SPDX-License-Identifier: Apache-2.0
// Match the references actually requested by the sealed laboratory caller.
// No text, paths, identities, evidence hashes or model values enter the receipt.
import { countReferences } from '../traces/reference-counts.mjs'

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
    received:0, current:0, obsolete:0, siblingHistory:0, cards:0, unavailable:0, malformed:0 }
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
  if (tally.malformed) return finish('malformed_record')
  if (tally.obsolete) return finish('obsolete_decision')
  if (tally.unavailable) return finish('unavailable')
  if (tally.delivered > tally.requested) return finish('only_first_six')
  return finish('verified')
}
