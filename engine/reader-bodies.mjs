// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseStrictInstant } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { readRecallAuthority } from '../.baselines/einzbern/dist/build/packages/core/src/recall-authority.js'
import { minutesReader } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { sourceProof } from './identity.mjs'
import { requireValue } from '../runtime/contract.mjs'

// Match the native recall-read work summary. Keep heavy work helpers off the
// ordinary candidate path and never return the raw workspace or its extensions.
async function readWork(state, item, full) {
  const { workflowStatus } = await import('../.baselines/einzbern/dist/build/packages/core/src/work-validation.js')
  const { storyFields } = await import('../.baselines/einzbern/dist/build/packages/core/src/story-fields.js')
  const { workContent } = await import('../.baselines/einzbern/dist/build/packages/core/src/work-content.js')
  const { involvedProjectsOf } = await import('../.baselines/einzbern/dist/build/packages/core/src/involved-projects.js')
  const { templateBindingFromWorkRecord } = await import('../.baselines/einzbern/dist/build/packages/core/src/template-admission.js')
  const templateBinding = templateBindingFromWorkRecord(item)
  const scope = item.extensions['advisory:scope']?.value
  const record = { id: item.id, externalKey: item.externalKey, kind: item.kind, status: workflowStatus(item),
    projectId: item.projectId, parentId: item.parentId, revision: item.revision, tombstone: item.tombstone,
    scopeDigest: item.scopeDigest ?? null, title: item.title ?? null, summary: item.summary ?? null,
    involvedProjects: involvedProjectsOf(item), createdAt: item.createdAt ?? null, labels: item.labels ?? [],
    ...(templateBinding && { templateBinding }), fields: storyFields(item), content: workContent(item),
    scope: typeof scope === 'string' ? scope : '' }
  if (!full) return { record }
  const { workContentContext } = await import('../.baselines/einzbern/dist/build/packages/core/src/work-content-context.js')
  return { record, context: workContentContext(state, item.id) }
}

async function readRecords(gen, { state, authority }, pending, at, full) {
  requireValue(state.metadata.workspaceId === gen.workspaceId && state.headEventHash === gen.header.headEventHash &&
    state.version === gen.header.version && !state.library?.rejectedEvents?.length, 'snapshot_changed')
  const records = new Map()
  for (const user of [false, true]) {
    const cards = pending.filter(c => c.kind === 'card' && (c.scope === 'user') === user)
    if (!cards.length) continue
    const { readKnowledgeBodies } = await import('../.baselines/einzbern/dist/build/packages/core/src/knowledge-core.js')
    const ids = cards.map(c => user ? c.ref.slice(5) : c.ref)
    const answers = await readKnowledgeBodies(gen.root, ids, { at, ...(user && { scope: 'user' }) },
      user ? undefined : authority)
    requireValue(answers.length === ids.length, 'snapshot_changed')
    for (const [i, row] of answers.entries()) {
      const card = cards[i]
      const record = row.result
      requireValue(row.id === ids[i] && record?.id === ids[i] && record.freshness === 'fresh' &&
        typeof record.body === 'string' && String(record.revision) === card.revision &&
        record.bodySha256 === card.bodySha256 && Buffer.byteLength(record.body) === card.bodyBytes &&
        createHash('sha256').update(record.body).digest('hex') === record.bodySha256, 'snapshot_changed')
      records.set(card.ref, { record })
    }
  }
  let readMinutes, work
  for (const row of pending) {
    const { ref, kind } = row
    if (kind === 'minutes') {
      readMinutes ??= minutesReader(state)
      const record = readMinutes(ref)
      const [id, number] = ref.split('#D')
      requireValue(record.id === id && (!number || record.decisions.some(d =>
        d.number === Number(number) && d.status === 'valid' && d.text === row.text)), 'snapshot_changed')
      records.set(ref, { record: full ? readMinutes(id, 'all') : record })
    } else if (kind === 'work') {
      work ??= new Map(state.work.filter(item => !item.tombstone).map(item => [item.id, item]))
      const item = work.get(ref)
      requireValue(item && String(item.revision) === row.revision, 'snapshot_changed')
      records.set(ref, await readWork(state, item, full))
    }
  }
  return records
}

function reference(gen, input, instant) {
  const ref = typeof input === 'string' ? input : input?.ref
  requireValue(typeof ref === 'string' && ref.length > 0, 'unsupported_reference')
  let row = gen.byRef.get(ref)
  if (!row && /^minutes:[^#]+$/u.test(ref)) {
    // The native whole-minutes reader includes only active decisions unless
    // the caller explicitly requests history. Bind it to this exact head.
    requireValue(gen.eligible.some(c => c.kind === 'minutes' && c.ref.startsWith(ref + '#D')), 'unsupported_reference')
    row = { ref, kind: 'minutes', status: 'valid', revision: gen.header.headEventHash }
  }
  requireValue(row?.status === 'valid' && ['card', 'work', 'minutes', 'project', 'tool'].includes(row.kind),
    'unsupported_reference')
  requireValue(input?.revision === undefined || String(input.revision) === row.revision, 'snapshot_changed')
  const { recordedAt, validFrom, validUntil } = row.time ?? {}
  requireValue((!recordedAt || parseStrictInstant(recordedAt) <= instant) &&
    (!validFrom || parseStrictInstant(validFrom) <= instant) &&
    (!validUntil || instant < parseStrictInstant(validUntil)), 'snapshot_changed')
  if (row.lastVerified) {
    const age = instant - parseStrictInstant(row.lastVerified)
    requireValue(age >= 0n && age <= BigInt(row.maximumAgeDays) * 86400000000000n, 'snapshot_changed')
  }
  return row
}

export function entityRecord(row) {
  requireValue(row?.status === 'valid' && ['project', 'tool'].includes(row.kind), 'unsupported_reference')
  return { id: row.ref, name: row.title, summary: row.text, revision: row.revision }
}

// A generation owns its body cache. No row, success or failure is reusable
// after replacement. Only serialized, explicitly requested records enter LRU.
export function createBodyReader(gen, { device = process.env.EINZBERN_HOME || join(homedir(), '.einzbern'),
  source, proof, getSource, maxBytes = 4 * 1024 * 1024, maxRecords = 256 } = {}) {
  requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 0 &&
    Number.isSafeInteger(maxRecords) && maxRecords >= 0, 'invalid_request')
  const cache = new Map()
  const stats = { bytes: 0, hits: 0, misses: 0, loads: 0, evictions: 0 }
  let opening, timer
  function release() {
    source = undefined
    clearTimeout(timer)
  }
  function retain(value) {
    release()
    if (proof.bytes > 256 * 1024 * 1024) return
    source = value
    timer = setTimeout(release, 30000)
    timer.unref()
  }
  if (source) retain(source)
  async function open() {
    requireValue(gen.root, 'unverified_library')
    proof ??= await sourceProof({ libraryPath: gen.root, entry: { projectPath: gen.root } }, device)
    requireValue(proof.key === gen.epoch && proof(), 'snapshot_changed')
    // Resident groups share the library's bounded authority. Only this
    // generation's validated references enter its private record cache.
    if (getSource) {
      const shared = await getSource()
      requireValue(gen.valid() && proof(), 'snapshot_changed')
      return shared
    }
    if (!source) {
      const view = await readRecallAuthority(gen.root, true)
      requireValue(gen.valid() && proof(), 'snapshot_changed')
      retain(view)
      return view
    }
    return source
  }
  function remember(key, result) {
    const json = JSON.stringify(result)
    const bytes = Buffer.byteLength(json)
    if (bytes > maxBytes || !maxRecords || cache.has(key)) return
    while (cache.size >= maxRecords || stats.bytes + bytes > maxBytes) {
      const [old, entry] = cache.entries().next().value
      cache.delete(old)
      stats.bytes -= entry.bytes
      stats.evictions++
    }
    cache.set(key, { json, bytes })
    stats.bytes += bytes
  }
  async function readBatch(refs, { at = new Date().toISOString(), full = false, headEventHash } = {}) {
    const { version, headEventHash: head } = gen.header
    const instant = parseStrictInstant(at)
    requireValue(gen.valid() && (headEventHash === undefined || headEventHash === head) &&
      (!Number.isFinite(gen.expires) || instant / 1000000n <= BigInt(gen.expires)), 'snapshot_changed')
    requireValue(Array.isArray(refs) && refs.length > 0 && typeof full === 'boolean', 'invalid_request')
    const rows = refs.map(input => reference(gen, input, instant))
    const unique = new Map(rows.map(row => [row.ref, row]))
    const results = new Map()
    const pending = []
    const key = row => JSON.stringify([row.ref, row.revision, full && ['minutes', 'work'].includes(row.kind)])
    for (const row of unique.values()) {
      const index = key(row)
      const entry = cache.get(index)
      if (entry) {
        cache.delete(index)
        cache.set(index, entry)
        results.set(row.ref, JSON.parse(entry.json))
        stats.hits++
      } else if (row.kind === 'project' || row.kind === 'tool') {
        results.set(row.ref, { record: entityRecord(row) })
      } else {
        stats.misses++
        pending.push(row)
      }
    }
    if (pending.length) {
      opening ??= open().finally(() => { opening = undefined })
      const view = await opening
      stats.loads++
      const loaded = await readRecords(gen, view, pending, at, full)
      requireValue(gen.valid() && proof(), 'snapshot_changed')
      for (const row of pending) {
        const result = loaded.get(row.ref)
        requireValue(result, 'unsupported_reference')
        remember(key(row), result)
        results.set(row.ref, result)
      }
    }
    // A purely hot read did not enter open(). Check the metadata inventory
    // here as well, including when a caller still holds the old generation.
    requireValue(gen.valid() && (pending.length > 0 || !proof || proof()), 'snapshot_changed')
    return { schemaVersion: 'tcrn.recall-read.v1', reasonCode: 'RECALL_READ_READY', workspaceId: gen.workspaceId,
      version, headEventHash: head, full, records: rows.map(({ ref, kind, revision }) =>
        ({ ref, kind, revision, ok: true, ...results.get(ref) })) }
  }
  readBatch.stats = () => ({ ...stats, entries: cache.size })
  readBatch.dispose = () => {
    release()
    cache.clear()
    stats.bytes = 0
  }
  return readBatch
}
