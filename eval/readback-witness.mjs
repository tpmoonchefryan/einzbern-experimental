// SPDX-License-Identifier: Apache-2.0
// Match the references actually requested by the sealed laboratory caller.
// No text, paths, identities, evidence hashes or model values enter the receipt.
import { createHash } from 'node:crypto'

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

  for (const row of response.records) {
    if (row.ok !== true) {
      tally.unavailable++
      continue
    }
    const data = row.record
    const match = minute.exec(row.ref)
    if (!match) {
      if (row.kind === 'card' && data?.id === card.exec(row.ref)[1] && typeof data.body === 'string' &&
          data.body.length && createHash('sha256').update(data.body).digest('hex') === data.bodySha256)
        tally.cards++
      else tally.malformed++
      continue
    }
    if (row.kind !== 'minutes' || data?.id !== match[1] || !Array.isArray(data.decisions)) {
      tally.malformed++
      continue
    }
    // A numbered read should contain one decision. A full read can also
    // contain withdrawn siblings. Never count a supersededBy pointer or
    // the history of another clause as the status of the requested one.
    const requestedNumber = match[2] === undefined ? null : Number(match[2])
    const seen = new Set()
    for (const clause of data.decisions) {
      const number = clause?.number
      if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) {
        tally.malformed++
        continue
      }
      seen.add(number)
      if (requestedNumber !== null && number !== requestedNumber) {
        if (!response.full || !['valid', 'obsolete'].includes(clause.status)) tally.malformed++
        if (clause.status === 'obsolete') tally.siblingHistory++
        continue
      }
      // Only the default whole-minute view omits status on valid rows.
      if (clause.status === 'obsolete') tally.obsolete++
      else if (clause.status === 'valid' ||
               (!response.full && requestedNumber === null && !Object.hasOwn(clause, 'status'))) tally.current++
      else tally.malformed++
    }
    if (!seen.size || requestedNumber !== null && !seen.has(requestedNumber)) tally.unavailable++
  }
  if (tally.malformed) return finish('malformed_record')
  if (tally.obsolete) return finish('obsolete_decision')
  if (tally.unavailable) return finish('unavailable')
  if (tally.delivered > tally.requested) return finish('only_first_six')
  return finish('verified')
}
