// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto'
import { parseStrictInstant } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { requireValue } from '../runtime/contract.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
const separator = ' · '

// Treat the entire batch as one read. A different version, a reordered
// record or even one corrupt body cannot be combined with an earlier hit.
export function verifyBatch(result, refs, full) {
  requireValue(result?.schemaVersion === 'tcrn.recall-read.v1' && result.reasonCode === 'RECALL_READ_READY' &&
    result.workspaceId && result.headEventHash && Number.isSafeInteger(result.version) && result.full === full &&
    Array.isArray(result.records) && result.records.length === refs.length, 'invalid_readback')
  for (const [index, ref] of refs.entries()) {
    const row = result.records[index]
    const [id, clause] = ref.replace(/^user\//u, '').split('#')
    const kind = id.startsWith('knowledge:') ? 'card' : id.split(':')[0]
    requireValue(row?.ok === true && row.ref === ref && row.kind === kind && row.record?.id === id &&
      typeof row.revision === 'string' && row.revision, 'invalid_readback')
    const record = row.record
    if (kind === 'card') {
      requireValue(typeof record.body === 'string' && record.body.trim() && String(record.revision) === row.revision &&
        (record.freshness === undefined || record.freshness === 'fresh') &&
        (record.scope === 'user') === ref.startsWith('user/') &&
        digest(record.body) === record.bodySha256, 'invalid_readback')
    } else if (kind === 'minutes' && clause) {
      requireValue(Array.isArray(record.decisions), 'invalid_readback')
      const number = Number(clause.slice(1))
      const target = record.decisions.filter(d => d.number === number)
      requireValue(target.length === 1 && target[0].status === 'valid' &&
        typeof target[0].text === 'string' && target[0].text.trim() &&
        (full || record.decisions.length === 1), 'invalid_readback')
    } else if (kind !== 'minutes') requireValue(String(record.revision) === row.revision, 'invalid_readback')
  }
}

// Candidates have already passed ranking, pinning and the metadata budget.
// Never evict another hit to fit a body or publish a partial quotation.
export async function withFacts(generation, response, at = new Date().toISOString()) {
  if (!response?.references?.length) return response
  // A request can race a successor publication. Even a title-only hit on
  // the new head would disclose a future decision at the original instant.
  const instant = parseStrictInstant(at)
  for (const reference of response.references) {
    const entry = generation?.byRef?.get(reference.ref)
    const { recordedAt, validFrom, validUntil } = entry?.time ?? reference.time ?? {}
    requireValue((!recordedAt || parseStrictInstant(recordedAt) <= instant) &&
      (!validFrom || parseStrictInstant(validFrom) <= instant) &&
      (!validUntil || instant < parseStrictInstant(validUntil)), 'snapshot_changed')
  }
  if (!generation?.readBatch) return response
  const { workspaceId, headEventHash, version, perPromptBytes } = response
  const context = [...response.context]
  const references = [...response.references]
  let remaining = perPromptBytes - Buffer.byteLength(context.join('\n'))
  requireValue(context.length === references.length && Number.isSafeInteger(remaining) && remaining >= 0,
    'invalid_recall')
  const review = new Set(response.governanceReview?.references?.map(r => r.ref))
  const indexes = []
  for (const [index, { ref, kind }] of references.entries()) {
    requireValue(context[index].endsWith(separator + ref), 'invalid_recall')
    if (review.has(ref) || (kind !== 'card' && !(kind === 'minutes' && /#D[1-9]\d*$/u.test(ref)))) continue
    const entry = generation.byRef?.get(ref)
    const bytes = entry?.bodyBytes ?? (kind === 'minutes' && entry?.text ? Buffer.byteLength(entry.text) : 1)
    if (bytes + Buffer.byteLength(separator) + 2 <= remaining) indexes.push(index)
  }
  if (!indexes.length) return response
  const refs = indexes.map(index => references[index].ref)
  const result = await generation.readBatch(refs, { headEventHash, at, full:false })
  verifyBatch(result, refs, false)
  requireValue(result.workspaceId === workspaceId && result.headEventHash === headEventHash &&
    result.version === version && (!generation.valid || generation.valid()), 'snapshot_changed')
  for (const [offset, index] of indexes.entries()) {
    const row = result.records[offset]
    const { ref, revision, kind } = references[index]
    requireValue(row.kind === kind && row.revision === revision, 'snapshot_changed')
    const body = kind === 'card' ? row.record.body : row.record.decisions[0].text
    const sha256 = kind === 'card' ? row.record.bodySha256 : digest(body)
    const expected = generation.byRef?.get(ref)
    const expectedDigest = expected?.bodySha256 ?? expected?.source?.bodySha256
    if (expected) requireValue(expected.status === 'valid' && expected.revision === revision &&
      (!expectedDigest || expectedDigest === sha256) &&
      (kind !== 'minutes' || expected.text === body), 'snapshot_changed')
    // Encode line breaks and controls as data. Existing receivers locate
    // the stable reference at the end of each line.
    const extra = JSON.stringify(body) + separator
    const cost = Buffer.byteLength(extra)
    if (cost > remaining) continue
    remaining -= cost
    context[index] = context[index].slice(0, -ref.length) + extra + ref
    references[index] = { ...references[index], inline:{ sha256, bytes:Buffer.byteLength(body) } }
  }
  return { ...response, context, references }
}
