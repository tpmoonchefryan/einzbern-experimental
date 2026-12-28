// SPDX-License-Identifier: Apache-2.0
import { canonicalSha256, parseStrictInstant } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { resolveIntrinsicKnowledgeScope } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-scope.js'
import { requireValue } from '../runtime/contract.mjs'

const types = new Set(['fact', 'experience', 'decision', 'state', 'event'])
const unique = values => [...new Set(values)]
const identifier = value => typeof value === 'string' && /^[^\s\p{Cc}]+$/u.test(value)
const aliasKey = value => value.normalize('NFKC').trim().toLowerCase()

function index(map, key, ref) {
  const entries = map.get(key)
  if (!entries) map.set(key, [ref])
  else if (entries.at(-1) !== ref) entries.push(ref)
}

function checkSource(row, workspaceId) {
  for (const id of [row.workspaceId, row.libraryId, row.source?.workspaceId, row.source?.libraryId]) {
    requireValue(id == null || id === workspaceId, 'knowledge_workspace_mismatch')
  }
}

function timeOf(row) {
  const time = row.time ?? row
  requireValue(typeof time === 'object' && !Array.isArray(time), 'invalid_knowledge_time')
  const recordedAt = time.recordedAt ?? row.updatedAt ?? null
  return {
    recordedAt,
    occurredAt: time.occurredAt ?? null,
    validFrom: time.validFrom ?? recordedAt,
    validUntil: time.validUntil ?? null,
  }
}

function cardFields(card) {
  requireValue(identifier(card.id), 'invalid_card')
  const ref = card.scope === 'user' ? 'user/' + card.id : card.id
  const scope = card.projectId === null ? resolveIntrinsicKnowledgeScope(card) : null
  const references = card.sourceReferences ?? []
  // Keep file provenance available without treating relative paths as decisions.
  const decidedIn = references.filter(ref => ref.includes('://') || /^[a-z][a-z0-9+.-]*:/iu.test(ref))
  return {
    kind: 'card', ref, title: card.subject,
    text: [card.subject, card.summary, card.snippet].filter(Boolean).join('\n'),
    types: [card.kind === 'guide' ? 'experience' : card.kind, card.category],
    aliases: Object.values(card.expansions ?? {}).flat(),
    projectIds: scope?.projectIds ?? [],
    relations: [
      ...(card.linkedEvidenceIds ?? []).map(ref => ({ type: 'evidence', ref })),
      ...(card.linkedGateIds ?? []).map(ref => ({ type: 'gate', ref })),
    ],
    decidedIn: [...decidedIn, ...(card.linkedDecisionIds ?? [])],
    withheld: scope?.kind === 'unresolved-legacy' || card.lifecycle != null && card.lifecycle !== 'active' ||
      card.promotionState === 'rejected' || card.freshnessState === 'stale' ||
      card.retrievalDisposition != null && card.retrievalDisposition !== 'default' ||
      card.exportDisposition != null && card.exportDisposition !== 'metadata-only',
  }
}

function workFields(item) {
  const forward = item.relations?.forward ?? item.extensions?.['advisory:relations']?.value ?? {}
  const relations = item.parentId ? [{ type: 'parent', ref: item.parentId }] : []
  for (const type of ['blockedBy', 'implements', 'supersedes', 'fixes']) {
    for (const ref of forward[type] ?? []) relations.push({ type, ref })
  }
  return {
    ref: item.id, kind: 'work', recordKind: item.kind, state: item.status,
    text: [item.title, item.summary].filter(Boolean).join('\n'), types: ['state'], relations,
    decidedIn: forward.decidedIn ?? item.extensions?.['advisory:decided-by']?.value ?? [],
  }
}

function candidate(row, fields, workspaceId) {
  checkSource(row, workspaceId)
  const { ref, kind } = fields
  const key = row.key ?? row.externalKey ?? ref
  const title = fields.title || row.title || row.name || key
  const text = fields.text ?? [title, row.summary, row.description].filter(Boolean).join('\n')
  const revision = String(row.revision ?? canonicalSha256(row))
  requireValue(identifier(ref) && identifier(revision) && identifier(kind) && typeof key === 'string' &&
    typeof title === 'string' && typeof text === 'string', 'invalid_knowledge_record')
  const projectId = row.projectId ?? row.source?.projectId ?? null
  const targets = [...(row.targetProjects ?? []), ...(row.involvedProjects?.targets ?? [])]
  const projectIds = unique([
    ...(projectId ? [projectId] : []), ...(kind === 'project' ? [ref] : []),
    ...(row.projectIds ?? []), ...(fields.projectIds ?? []),
    ...targets.filter(target => target.libraryId === workspaceId).map(target => target.projectId),
  ])
  const entityIds = unique([...projectIds, ...(kind === 'tool' ? [ref] : []),
    ...(row.entityIds ?? []), ...(row.toolIds ?? [])])
  requireValue(entityIds.every(identifier), 'invalid_knowledge_entity')
  const tags = unique([...(row.tags ?? []), ...(row.types ?? []).filter(label => !types.has(label))])
  const labels = [...(row.types ?? []), ...(fields.types ?? []), kind, ...tags]
  const aliases = unique([...(row.aliases ?? []), ...(fields.aliases ?? [])])
  requireValue(aliases.every(alias => typeof alias === 'string'), 'invalid_knowledge_record')
  const decidedIn = unique(fields.decidedIn ?? row.decidedIn ?? [])
  const linkedWorkIds = unique(row.linkedWorkIds ?? [])
  const links = Array.isArray(row.relations) ? row.relations : []
  const relations = [...links, ...(fields.relations ?? [])].map(({ type, ref }) => ({ type, ref }))
  for (const id of entityIds) if (id !== ref) relations.push({ type: 'entity', ref: id })
  for (const id of decidedIn) {
    // A non-file locator may contain spaces. Keep it in provenance and
    // decidedIn for the corroboration guard, never interpret it as a node.
    if (identifier(id)) relations.push({ type: 'decidedIn', ref: id })
  }
  for (const id of linkedWorkIds) relations.push({ type: 'work', ref: id })
  return {
    ref, key, title, text, kind, revision, status: 'valid', successor: null,
    types: unique(labels.filter(label => types.has(label))), tags, aliases, projectIds, entityIds,
    source: { workspaceId, ref, projectId, references: unique(row.sourceReferences ?? row.source?.references ?? []),
      ...(row.bodySha256 ? { bodySha256: row.bodySha256 } : {}),
      ...(row.sourceDigest ? { digest: row.sourceDigest } : {}) },
    time: timeOf(row), conditions: row.conditions == null ? [] : structuredClone(row.conditions),
    relations, decidedIn, linkedWorkIds,
    ...(row.targetProjects ? { targetProjects: structuredClone(row.targetProjects) } : {}),
    ...(kind === 'work' ? { recordKind: fields.recordKind ?? row.recordKind, state: fields.state ?? row.state } : {}),
    ...(kind === 'card' ? { scope: row.scope ?? 'workspace', roleScopes: unique(row.roleScopes ?? []) } : {}),
  }
}

// One decision can have at most one final declaration. There can be two
// descriptions of that event (an expanded ledger and the original minutes).
function evolution() {
  const ends = new Map()
  function end(ref, successor, when, declaredIn = null) {
    requireValue(identifier(ref) && (successor === null || identifier(successor)), 'invalid_successor')
    const previous = ends.get(ref)
    requireValue(!previous || previous.successor === successor, 'conflicting_successor')
    if (!previous || !previous.when) ends.set(ref, { successor, when, declaredIn })
  }
  function verify() {
    const checked = new Set()
    for (const ref of ends.keys()) {
      if (checked.has(ref)) continue
      const path = new Set()
      let current = ref
      while (ends.has(current) && !checked.has(current)) {
        requireValue(!path.has(current), 'successor_cycle')
        path.add(current)
        current = ends.get(current).successor
      }
      for (const id of path) checked.add(id)
    }
  }
  return { ends, end, verify }
}

/**
 * Derive a read-only view from one verified library snapshot. The caller
 * retains authority over which card metadata may be read. No body, file
 * path, device settings or model labels are needed for this projection.
 * The maps retain historical refs for tracing. Only valid rows may be used
 * as current evidence. Rebuild with the source records to query another at.
 */
export function projectKnowledge({ workspaceId, head, at, projects = [], tools = [], minutes = [],
  work = [], cards = [], records = [] }, { secondaryIndexes = true } = {}) {
  requireValue(identifier(workspaceId) && identifier(head), 'invalid_knowledge_snapshot')
  const now = parseStrictInstant(at)
  const byRef = new Map()
  const byEntity = new Map()
  const byAlias = new Map()
  const incoming = new Map()
  const minutesTime = new Map()
  const { ends, end, verify } = evolution()
  let nextChange = null
  function boundary(instant) {
    if (instant > now && (nextChange === null || instant < nextChange)) nextChange = instant
  }
  function add(row, fields) {
    const entry = candidate(row, fields, workspaceId)
    const { ref, time } = entry
    requireValue(!byRef.has(ref), 'ambiguous_ref')
    byRef.set(ref, entry)
    if (time.occurredAt !== null) parseStrictInstant(time.occurredAt)
    for (const instant of unique([time.recordedAt, time.validFrom])) {
      if (instant === null) continue
      const from = parseStrictInstant(instant)
      boundary(from)
      if (from > now) entry.status = 'obsolete'
    }
    if (time.validUntil !== null) {
      const until = parseStrictInstant(time.validUntil)
      requireValue(time.validFrom === null || parseStrictInstant(time.validFrom) <= until, 'invalid_validity_interval')
      boundary(until)
      if (until <= now) entry.status = 'obsolete'
    }
    const age = row.stalenessPolicy?.maximumAgeDays
    if (age != null && row.lastVerified && row.freshnessState !== 'unknown') {
      const verified = parseStrictInstant(row.lastVerified)
      const stale = verified + BigInt(age) * 86_400_000_000_000n + 1n
      boundary(verified)
      boundary(stale)
      if (now < verified || now >= stale) entry.status = 'obsolete'
    }
    function scopedRef(id) {
      requireValue(identifier(id), 'invalid_successor')
      return entry.scope === 'user' && !id.startsWith('user/') ? 'user/' + id : id
    }
    const next = row.successor ?? row.supersededBy?.decision ?? row.supersededBy ??
      row.extensions?.supersededBy ?? row.removal?.supersededBy
    if (next != null || row.removal || row.declaredIn && row.status === 'obsolete') {
      const when = row.removal?.removedAt ?? minutesTime.get(row.declaredIn) ?? time.validUntil
      end(ref, next == null ? null : scopedRef(next), when, row.declaredIn)
    }
    if (typeof row.supersedes === 'string') end(scopedRef(row.supersedes), ref, time.validFrom)
    for (const old of Array.isArray(row.supersedes) ? row.supersedes : []) end(scopedRef(old), ref, time.validFrom)
    const status = fields.state == null ? row.status : null
    if (fields.withheld || row.tombstone || row.archived || row.withdrawn ||
      (status != null && !['active', 'valid'].includes(status) && !(status === 'obsolete' && ends.has(ref)))) {
      entry.status = 'obsolete'
    }
  }
  for (const row of projects) add(row, { kind: 'project', ref: row.id, types: ['fact'] })
  for (const row of tools) add(row, { kind: 'tool', ref: row.id, types: ['fact'] })
  for (const row of minutes) {
    checkSource(row, workspaceId)
    if (row.tombstone) continue
    requireValue(identifier(row.id) && Array.isArray(row.decisions), 'invalid_minutes')
    const recordedAt = row.recordedAt ?? row.updatedAt ?? null
    minutesTime.set(row.id, recordedAt)
    for (const { decision, by } of row.declarations?.supersedes ?? []) {
      const successor = typeof by === 'number' ? row.id + '#D' + by : by
      end(decision, successor, recordedAt, row.id)
    }
    for (const ref of row.declarations?.withdraws ?? []) end(ref, null, recordedAt, row.id)
  }
  for (const row of minutes) {
    if (row.tombstone) continue
    row.decisions.forEach((value, index) => {
      const decision = typeof value === 'string' ? { text: value } : value
      const number = decision.number ?? index + 1
      requireValue(Number.isSafeInteger(number) && number > 0 && typeof decision.text === 'string', 'invalid_decision')
      const ref = row.id + '#D' + number
      const metadata = row.decisionMetadata?.[index] ?? {}
      const clause = { ...metadata, ...decision, projectId: row.projectId ?? null, recordedAt: minutesTime.get(row.id),
        externalKey: row.externalKey ?? row.id, linkedWorkIds: row.linkedWorkIds ?? [] }
      if (clause.revision == null) {
        // The ledger attaches the current status and links to an immutable
        // clause. The same source clause must keep its revision when read raw.
        const { status, supersededBy, declaredIn, supersedes, ...original } = clause
        clause.revision = canonicalSha256({ ...original, ref, number, title: clause.title || row.title || row.id })
      }
      const relations = (row.declarations?.coexists ?? []).map(ref => ({ type: 'coexists', ref }))
      add(clause, { ref, kind: 'minutes', title: clause.title || row.title, text: decision.text, types: ['decision'],
        aliases: [row.id, clause.externalKey + '#D' + number], relations })
    })
  }
  for (const row of work) add(row, workFields(row))
  for (const entry of cards) {
    checkSource(entry, workspaceId)
    const card = entry.metadata ?? entry
    add(card, cardFields(card))
  }
  for (const row of records) {
    const types = row.kind === 'minutes' ? ['decision'] : row.kind === 'work' ? ['state'] : []
    add(row, { ref: row.ref, kind: row.kind, text: row.text, types })
  }
  verify()
  // Pages can arrive in different orders. Emit the same sequence of edges
  // for each node in a succession chain on a cold rebuild and a refresh.
  for (const ref of [...ends.keys()].sort()) {
    const { successor, when, declaredIn } = ends.get(ref)
    const entry = byRef.get(ref)
    const effectiveAt = when ?? byRef.get(successor)?.time.validFrom
    if (effectiveAt != null) {
      const until = parseStrictInstant(effectiveAt)
      boundary(until)
      if (entry && (!entry.time.validUntil || until < parseStrictInstant(entry.time.validUntil))) {
        entry.time.validUntil = effectiveAt
      }
      if (until > now) continue
    }
    byRef.get(successor)?.relations.push({ type: 'supersedes', ref })
    if (!entry) continue
    entry.status = 'obsolete'
    entry.successor = successor
    if (successor) entry.relations.push({ type: 'supersededBy', ref: successor })
    if (declaredIn) entry.relations.push({ type: 'declaredIn', ref: declaredIn })
  }
  const candidates = [...byRef.values()]
  for (const row of candidates) {
    // The resident maintains its own query indexes. It still verifies all
    // relation identifiers before allowing the projection to be published.
    if (secondaryIndexes) {
      for (const id of row.entityIds) index(byEntity, id, row.ref)
      for (const alias of [row.ref, row.key, row.title, ...row.aliases]) {
        const key = aliasKey(alias)
        if (key) index(byAlias, key, row.ref)
      }
    }
    for (const relation of row.relations) {
      requireValue(identifier(relation.type) && identifier(relation.ref), 'invalid_knowledge_relation')
      if (secondaryIndexes) index(incoming, relation.ref, row.ref)
    }
  }
  // Last whole millisecond that can be reused safely, including a strict
  // inclusive last-verified freshness boundary in the legacy reader.
  const expires = nextChange === null ? Infinity : Number((nextChange - 1n) / 1_000_000n)
  return { workspaceId, head, at, candidates, byRef, ...(secondaryIndexes && { byEntity, byAlias, incoming }), expires }
}
