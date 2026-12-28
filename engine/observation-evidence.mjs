// SPDX-License-Identifier: Apache-2.0
import { createHash, createHmac } from 'node:crypto'
import { fstatSync, readSync } from 'node:fs'
import { inspectDecision } from './policy-action.mjs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'

const proofTypes = new Map([
  ['candidate', ['candidate_result']],
  ['delivery', ['host_input']],
  ['read', ['independent_read']],
  ['answer', ['model_answer']],
  ['action', ['final_artifact', 'action_receipt']],
  ['correction', ['user_correction']],
])
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/#-]{1,256}$/u.test(value)
const fields = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key))
const sourceFields = ['workspaceId', 'headEventHash', 'version', 'ref', 'revision', 'bodySha256', 'targetSha256']

// Only these bounded columns can be returned by an observation query.
export function checkObservationRow(row) {
  requireValue(Number.isSafeInteger(row.id) && Number.isSafeInteger(row.at) &&
    /^\d+\.\d+\.\d+(?:-experimental\.\d+)?$/u.test(row.version) &&
    [row.request, row.source, row.binding, row.target, row.proof].every(digest) &&
    (row.previous === null || digest(row.previous)) && proofTypes.get(row.kind)?.includes(row.type) &&
    (['answer', 'action'].includes(row.kind) ? digest(row.value) : row.value === null),
  'invalid_observation_row')
}

// The controller selects the exact observed bytes independently of the event
// envelope. No paths or file names are accepted on stdin. Refuse pipes and
// devices here so an absent witness cannot block the host.
export function readObservationProof() {
  try {
    const file = fstatSync(3)
    requireValue(file.isFile() && file.size > 0 && file.size <= 1024 * 1024, 'invalid_observation_proof')
    const bytes = Buffer.alloc(file.size)
    let offset = 0
    while (offset < file.size) {
      const count = readSync(3, bytes, offset, file.size - offset, offset)
      requireValue(count > 0, 'invalid_observation_proof')
      offset += count
    }
    requireValue(fstatSync(3).size === file.size, 'invalid_observation_proof')
    return bytes
  } catch {
    throw new ReplayError('invalid_observation_proof')
  }
}

function parseProof(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new ReplayError('invalid_observation_proof')
  }
}

function checkSource(source) {
  requireValue(fields(source, sourceFields) && identifier(source.workspaceId) && digest(source.headEventHash) &&
    (source.version === undefined || Number.isSafeInteger(source.version) && source.version >= 0) &&
    identifier(source.ref) && identifier(source.revision) && digest(source.bodySha256) &&
    (source.targetSha256 === undefined || digest(source.targetSha256)), 'invalid_observation_source')
}

function sameSnapshot(response, source) {
  return response.workspaceId === source.workspaceId && response.headEventHash === source.headEventHash &&
    (source.version === undefined || response.version === source.version)
}

// An independent read is a separate, successful product response at the
// pinned head. A full minute containing sibling history can only attest the
// exact, current numbered clause that was requested.
function verifyRead(bytes, source) {
  const response = parseProof(bytes)
  const valid = response?.schemaVersion === 'tcrn.recall-read.v1' && response.reasonCode === 'RECALL_READ_READY' &&
    sameSnapshot(response, source) &&
    response.ok !== false && typeof response.full === 'boolean' && Array.isArray(response.records)
  requireValue(valid, 'observation_read_mismatch')
  const rows = response.records.filter(row => row?.ref === source.ref)
  const [row] = rows
  requireValue(rows.length === 1 && row.ok === true && row.revision === source.revision,
    'observation_read_mismatch')
  if (row.kind === 'minutes') {
    const target = inspectDecision(row, response.full)
    requireValue(target.state === 'valid' && !target.successor && target.bodySha256 === source.bodySha256,
      'observation_read_mismatch')
    return
  }
  const card = row.record
  requireValue(row.kind === 'card' && typeof card?.body === 'string' && card.body.trim() &&
    card.id === source.ref.replace(/^user\//u, '') && (card.scope === 'user') === source.ref.startsWith('user/') &&
    String(card.revision) === source.revision && (card.freshness === undefined || card.freshness === 'fresh') &&
    card.bodySha256 === source.bodySha256 && hash(card.body) === source.bodySha256, 'observation_read_mismatch')
}

function observedValue(input, bytes) {
  const { source, evidence, requestId } = input
  requireValue(hash(bytes) === evidence.sha256, 'observation_proof_mismatch')
  switch (evidence.type) {
    case 'candidate_result': {
      const result = parseProof(bytes)
      requireValue(result?.schemaVersion === 'tcrn.recall-candidates.v1' && result.reasonCode === 'RECALL_READY' &&
        sameSnapshot(result, source) &&
        result.ok !== false && Array.isArray(result.references) && Array.isArray(result.context) &&
        result.references.length === result.context.length, 'observation_candidate_mismatch')
      const index = result.references.findIndex(row => row?.ref === source.ref)
      const item = result.references[index]
      requireValue(index >= 0 && result.references.findLastIndex(row => row?.ref === source.ref) === index &&
        item.revision === source.revision && item.source?.workspaceId === source.workspaceId &&
        (item.source.ref === undefined || item.source.ref === source.ref) &&
        (item.inline === undefined || item.inline?.sha256 === source.bodySha256) &&
        (item.source.bodySha256 === undefined || item.source.bodySha256 === source.bodySha256) &&
        typeof result.context[index] === 'string' && result.context[index].endsWith(' · ' + source.ref),
      'observation_candidate_mismatch')
      return null
    }
    case 'host_input':
      requireValue(evidence.sha256 === source.bodySha256, 'observation_body_mismatch')
      return null
    case 'independent_read':
      verifyRead(bytes, source)
      return null
    case 'action_receipt': {
      const receipt = parseProof(bytes)
      requireValue(receipt?.schemaVersion === 'emx.action-receipt.v1' && receipt.requestId === requestId &&
        receipt.status === 'succeeded' && receipt.sample === input.sample && digest(receipt.resultSha256) &&
        fields(receipt.source, sourceFields) &&
        sourceFields.every(key => receipt.source[key] === source[key]), 'observation_action_mismatch')
      return receipt.resultSha256
    }
    case 'user_correction':
      requireValue(evidence.sha256 === (source.targetSha256 ?? source.bodySha256), 'observation_correction_mismatch')
      return null
    default:
      return evidence.sha256 // independently collected model answer or final artifact
  }
}

// Identifiers and low-entropy values stay local to this call. Re-enabling
// telemetry creates a new generation, so late receipts cannot cross opt-ins.
export function observationKeys(input, generation, version, query) {
  const keys = ['requestId', 'sample']
  requireValue(fields(input, query ? keys : [...keys, 'source', 'kind', 'evidence', 'afterCorrection']) &&
    identifier(input.requestId) && ['synthetic', 'controlled', 'daily'].includes(input.sample),
  'invalid_observation_request')
  const tag = (...parts) => createHmac('sha256', generation).update(JSON.stringify(parts)).digest('hex')
  const request = id => tag('request', input.sample, id)
  const scope = { request: request(input.requestId), sample: input.sample }
  if (query) return scope
  const { source, kind, evidence, afterCorrection } = input
  checkSource(source)
  requireValue(fields(evidence, ['type', 'sha256']) && digest(evidence.sha256) &&
    proofTypes.get(kind)?.includes(evidence.type), 'invalid_observation_evidence')
  requireValue(afterCorrection === undefined || (identifier(afterCorrection) && afterCorrection !== input.requestId &&
    ['candidate', 'read'].includes(kind)), 'invalid_observation_followup')
  const target = source.targetSha256 ?? source.bodySha256
  const sourceKey = tag('source', source.workspaceId, source.ref)
  return {
    ...scope, source:sourceKey, kind, version, type:evidence.type,
    binding:tag('binding', version, sourceKey, source.headEventHash, source.version, source.revision, source.bodySha256, target),
    target:tag('value', target), proof:tag('proof', evidence.type, evidence.sha256),
    previous:afterCorrection ? request(afterCorrection) : null,
    verify(bytes) {
      const value = observedValue(input, bytes)
      return value === null ? null : tag('value', value)
    },
  }
}
