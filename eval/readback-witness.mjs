// SPDX-License-Identifier: Apache-2.0
// Match the references actually requested by the sealed laboratory caller.
// The counter receipt excludes text, identities, hashes and model values.
// Explicit offline evidence below has its own scoped, body-free contract.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { decisionReference, inspectDecision } from '../engine/policy-action.mjs'

const minute = /^(minutes:[a-f0-9]{24})(?:#D([1-9]\d*))?$/u
const card = /^(?:user\/)?(knowledge:[a-f0-9]{24})$/u
const text = value => typeof value === 'string' && value.trim().length > 0
const hash = value => createHash('sha256').update(value).digest('hex')
// Object keys may be reordered by a JSON relay. Preserve array order.
const checksum = payload => hash(JSON.stringify(payload, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value) ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value))
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const count = value => Number.isSafeInteger(value) && value >= 0
const phases = ['first', 'cold', 'engine-cold', 'harness-repeat']
const binding = value => ({ workspaceId:value?.workspaceId ?? null,
  headEventHash:value?.headEventHash ?? null, version:value?.version ?? null })
const validBinding = value => text(value?.workspaceId) && digest(value.headEventHash) && count(value.version)

export function readableRefs(candidate) {
  if (!Array.isArray(candidate?.context)) return []
  return candidate.context.map(line => typeof line === 'string' ? line.split(' · ').at(-1).trim() : '')
    .filter(key => /^(?:minutes:|(?:user\/)?knowledge:)/u.test(key))
}

// A whole-minute reference requests every returned decision. The native
// valid-only view may omit status. A numbered reference is always explicit.
function wholeMinute(record, full) {
  const malformed = { state:'malformed' }
  if (!Array.isArray(record.decisions)) return malformed
  if (!record.decisions.length) return { state:'unavailable' }
  const seen = new Set(), clauses = []
  let current = 0, obsolete = 0, withdrawn = 0, missingSuccessor = 0
  for (const item of record.decisions) {
    if (!count(item?.number) || !item.number || seen.has(item.number) || !text(item.text)) return malformed
    seen.add(item.number)
    const state = !full && !Object.hasOwn(item, 'status') ? 'valid' : item.status
    if (state === 'valid' && item.supersededBy == null) current++
    else if (state === 'withdrawn') withdrawn++
    else if (state === 'obsolete') {
      obsolete++
      if (!decisionReference(item.supersededBy?.decision)) missingSuccessor++
    } else return malformed
    clauses.push([item.number, state, item.text])
  }
  return { state:withdrawn ? 'withdrawn' : obsolete ? 'obsolete' : 'valid',
    current, obsolete, withdrawn, missingSuccessor, clauseCount:clauses.length,
    bodySha256:hash(JSON.stringify([record.title ?? null, record.summary ?? null, clauses])) }
}

function inspectTarget(candidate, row, full) {
  if (row?.ok === false) return { state:'unavailable' }
  const record = row?.record, malformed = { state:'malformed' }
  if (row?.ok !== true || !record || typeof row.ref !== 'string') return malformed
  const cardId = card.exec(row.ref)?.[1]
  const personal = row.ref.startsWith('user/')
  if (record.workspaceId !== undefined && record.workspaceId !== candidate.workspaceId) return malformed
  if (Object.hasOwn(record, 'revision') && (!count(record.revision) || !record.revision)) return malformed
  if (Object.hasOwn(record, 'projectId') && (!text(record.projectId) ||
      !personal && candidate?.projectId !== undefined && candidate.projectId !== record.projectId)) return malformed
  if (cardId) {
    // Native knowledge-body-read records omit projectId. Personal cards
    // disclose their user store. Duplicate versions are not a single body.
    if (row.kind !== 'card' || record.id !== cardId || !text(record.body) ||
        hash(record.body) !== record.bodySha256 || Object.hasOwn(record, 'versions') ||
        (personal ? record.scope !== 'user' : record.scope !== undefined && record.scope !== 'project') ||
        (record.schemaVersion !== undefined && record.schemaVersion !== 'tcrn.knowledge-body-read.v1') ||
        (record.explicit !== undefined && record.explicit !== true)) return malformed
    return { state:'card', bodySha256:record.bodySha256 }
  }
  const match = minute.exec(row.ref)
  if (!match || row.kind !== 'minutes' || record.id !== match[1] || !text(record.projectId) ||
      record.kind !== undefined && !['minutes','conference-minutes'].includes(record.kind)) return malformed
  if (!match[2]) return wholeMinute(record, full)
  const target = inspectDecision(row, full)
  return target.state === 'valid' && target.successor ? malformed : target
}

function inspectRead(candidate, refs, response) {
  const delivered = readableRefs(candidate)
  const tally = { delivered:delivered.length, requested:Array.isArray(refs) ? refs.length : 0,
    received:0, current:0, obsolete:0, withdrawn:0, missingSuccessor:0,
    siblingHistory:0, cards:0, unavailable:0, malformed:0 }
  const items = []
  const finish = reason => ({ items, witness:{ ...tally, reason, verified:reason === 'verified' } })
  if (!Array.isArray(refs) || !refs.length || refs.length !== Math.min(delivered.length, 6) ||
      new Set(refs).size !== refs.length || !refs.every((ref, i) => ref === delivered[i] &&
        (minute.test(ref) || card.test(ref)))) return finish('request_mismatch')
  if (candidate?.schemaVersion !== 'tcrn.recall-candidates.v1' ||
      response?.schemaVersion !== 'tcrn.recall-read.v1' || response.reasonCode !== 'RECALL_READ_READY' ||
      candidate.ok === false || response.ok === false ||
      !Array.isArray(response.records) || typeof response.full !== 'boolean') return finish('invalid_readback')
  if (!validBinding(candidate) || !isDeepStrictEqual(binding(candidate), binding(response)) ||
      candidate.projectId !== undefined && !text(candidate.projectId) ||
      response.projectId !== undefined && (!text(response.projectId) ||
        candidate.projectId !== undefined && candidate.projectId !== response.projectId))
    return finish('scope_or_head_changed')
  tally.received = response.records.length
  if (tally.received !== refs.length || refs.some((key, i) => response.records[i]?.ref !== key))
    return finish('record_mismatch')

  tally.work = 0
  for (const row of response.records) {
    const item = inspectTarget(candidate.projectId === undefined ? response : candidate, row, response.full)
    items.push(item)
    tally.siblingHistory += item.siblingHistory ?? 0
    tally.current += item.current ?? Number(item.state === 'valid')
    tally.obsolete += item.obsolete ?? Number(item.state === 'obsolete')
    tally.withdrawn += item.withdrawn ?? Number(item.state === 'withdrawn')
    tally.missingSuccessor += item.missingSuccessor ?? Number(item.state === 'obsolete' && !item.successor)
    if (item.state === 'card') tally.cards++
    if (item.state === 'unavailable') tally.unavailable++
    if (item.state === 'malformed') tally.malformed++
  }
  if (tally.malformed) return finish('malformed_record')
  if (tally.withdrawn) return finish('withdrawn_decision')
  if (tally.obsolete) return finish('obsolete_decision')
  if (tally.unavailable) return finish('unavailable')
  if (tally.delivered > tally.requested) return finish('only_first_six')
  return finish('verified')
}

export function readbackWitness(candidate, refs, response) {
  return inspectRead(candidate, refs, response).witness
}

// Offline only. The checksum catches edits and phase relabelling during
// collection. It cannot authenticate a host or prove that a process restarted.
export function readbackEvidence(candidate, refs, response, { commandStatus = null, phase = null } = {}) {
  const { items, witness } = inspectRead(candidate, refs, commandStatus === 0 ? response : undefined)
  if (!phases.includes(phase)) Object.assign(witness, { verified:false, reason:'invalid_phase' })
  if (commandStatus !== 0) Object.assign(witness, { verified:false, reason:'command_failed' })
  const targets = (Array.isArray(refs) ? refs : []).map((ref, index) => {
    const row = response?.records?.[index], item = items[index] ?? { state:'unavailable' }
    const hasSuccessor = item.missingSuccessor === 0 || Boolean(item.successor)
    return { ref, state:commandStatus === 0 ? item.state : 'command_failed',
      projectId:text(row?.record?.projectId) ? row.record.projectId : null,
      revision:count(row?.record?.revision) ? row.record.revision : null,
      clauseCount:item.clauseCount ?? Number(Boolean(item.clause)),
      bodySha256:item.bodySha256 ?? null, siblingHistory:item.siblingHistory ?? 0,
      successorState:item.state === 'obsolete' ? hasSuccessor ? 'unverified' : 'absent' : 'not_applicable',
      legacyEnvelopeObsolete:row?.status === 'obsolete' }
  })
  const evidence = { schemaVersion:'emx.readback-evidence.v1', phase, commandStatus,
    expected:binding(candidate), returned:binding(response), projectId:candidate?.projectId ?? response?.projectId ?? null,
    witness, targets }
  return { ...evidence, evidenceSha256:checksum(evidence) }
}

// Validate each receipt independently before comparing two target projections.
export function verifiedReadback(receipt) {
  if (receipt?.schemaVersion !== 'emx.readback-evidence.v1' || !phases.includes(receipt.phase) ||
      receipt.commandStatus !== 0 || !validBinding(receipt.expected) ||
      !isDeepStrictEqual(receipt.expected, receipt.returned) ||
      receipt.projectId !== null && !text(receipt.projectId)) return false
  const { evidenceSha256, ...payload } = receipt
  const rows = receipt.targets
  if (!digest(evidenceSha256) || checksum(payload) !== evidenceSha256 ||
      !Array.isArray(rows) || !rows.length || rows.length > 6 ||
      new Set(rows.map(r => r?.ref)).size !== rows.length) return false
  let current = 0, cards = 0, siblingHistory = 0
  for (const row of rows) {
    if (!digest(row?.bodySha256) || !count(row.siblingHistory) || !count(row.clauseCount) ||
        row.successorState !== 'not_applicable' || typeof row.legacyEnvelopeObsolete !== 'boolean' ||
        typeof row.ref !== 'string' || row.projectId !== null && !text(row.projectId) ||
        row.revision !== null && (!count(row.revision) || !row.revision) ||
        row.projectId !== null && receipt.projectId !== null && !row.ref.startsWith('user/') &&
          row.projectId !== receipt.projectId) return false
    if (card.test(row.ref)) {
      if (row.state !== 'card' || row.clauseCount || row.siblingHistory) return false
      cards++
    } else {
      const ref = minute.exec(row.ref)
      if (!ref || !row.projectId || row.state !== 'valid' || !row.clauseCount ||
          (ref[2] ? !decisionReference(row.ref) || row.clauseCount !== 1 : row.siblingHistory)) return false
      current += row.clauseCount
      siblingHistory += row.siblingHistory
    }
  }
  return isDeepStrictEqual(receipt.witness, { verified:true, reason:'verified',
    delivered:rows.length, requested:rows.length, received:rows.length,
    current, cards, siblingHistory, work:0, withdrawn:0, obsolete:0,
    unavailable:0, malformed:0, missingSuccessor:0 })
}

export function compareReadbacks(first, repeated) {
  if (!first || !repeated) return { verified:false, reason:!first ? 'first_read_missing' : 'repeat_read_missing' }
  if (first.phase !== 'first' || !phases.slice(1).includes(repeated.phase))
    return { verified:false, reason:'invalid_phase' }
  if (!verifiedReadback(first) || !verifiedReadback(repeated)) return { verified:false, reason:'readback_unverified' }
  if (!isDeepStrictEqual(first.expected, repeated.expected) || first.projectId !== repeated.projectId)
    return { verified:false, reason:'snapshot_changed' }
  // Ignore unrelated historical clauses and legacy envelope flags. Their
  // diagnostics are retained and independently checked in each receipt.
  const targets = receipt => receipt.targets.map(({ siblingHistory, legacyEnvelopeObsolete, ...target }) => target)
  const same = isDeepStrictEqual(targets(first), targets(repeated))
  return { verified:same, reason:same ? 'consistent' : 'target_or_body_changed' }
}
