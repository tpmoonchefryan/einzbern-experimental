// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util'
import { readRecallAuthority } from '../.baselines/einzbern/dist/build/packages/core/src/recall-authority.js'
import { scopedWorkspaceState } from '../.baselines/einzbern/dist/build/packages/core/src/project-scope.js'
import { minutesView } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { RECALL_INDEXED_WORK_KINDS } from '../.baselines/einzbern/dist/build/packages/core/src/recall.js'
import { governanceDecisions, governanceReview, recallMetadataOnly } from '../.baselines/einzbern/dist/build/packages/core/src/recall-inputs.js'
import { listKnowledgeMetadataFast } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-read.js'
import { intrinsicScopeMatchesProject } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-scope.js'
import { candidateHits, compileConstraints } from './delivery.mjs'
import { constraintOrder, maintainConstraints } from './constraint-index.mjs'
import { maintainRecallIndex } from './global-recall.mjs'
import { projectKnowledge } from './knowledge-view.mjs'
import { createBodyReader } from './reader-bodies.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { sourceProof } from './identity.mjs'

async function cards(root, user, at, authority) {
  const records = []
  let snapshot
  for (;;) {
    // Omitting projectId selects the entire verified library, including generic cards.
    const query = { at, limit: Number.MAX_SAFE_INTEGER, offset: records.length, ...(user && { scope: 'user' }) }
    const result = await listKnowledgeMetadataFast(root, query, authority)
    requireValue(result.reasonCode === 'KNOWLEDGE_LIST_READY' && result.snapshot && result.withheldCount === 0 &&
      (!snapshot || snapshot === result.snapshot) && result.offset === records.length, 'cards_incomplete')
    snapshot = result.snapshot
    for (const entry of result.records) {
      const card = entry.metadata ?? entry
      requireValue(user ? card.scope === 'user' : ['project', 'role', 'workspace'].includes(card.scope), 'scope_mismatch')
      records.push(card)
    }
    if (!result.truncated) {
      requireValue(result.total === records.length, 'cards_incomplete')
      return records
    }
    requireValue(result.records.length > 0, 'cards_incomplete')
  }
}

export function expiry(records) {
  let expires = Infinity
  for (const record of records) {
    const card = record.metadata ?? record
    const days = card.stalenessPolicy?.maximumAgeDays
    if (days == null || !card.lastVerified || card.freshnessState === 'unknown') continue
    const until = Date.parse(card.lastVerified) + days * 86400000
    requireValue(Number.isFinite(until), 'unknown_freshness')
    expires = Math.min(expires, until)
  }
  return expires
}

function verifyGovernance(state, projectId) {
  if (projectId === null) return { targetProjectId: null, reasonCode: 'NO_TARGETED_DECISIONS', references: [] }
  const review = governanceReview(state, projectId)
  requireValue(review.reasonCode !== 'GOVERNANCE_INCOMPLETE', 'governance_incomplete')
  const libraryId = state.metadata.workspaceId
  for (const { sourceProjectId, ref } of review.references) {
    const entries = governanceDecisions(state, { libraryId, projectId: sourceProjectId }, { libraryId, projectId })
    requireValue(entries.some(d => d.ref === ref && d.status === 'valid'), 'governance_incomplete')
  }
  return review
}

function targetHeader(state, projectId) {
  const scoped = scopedWorkspaceState(state, projectId ?? undefined)
  requireValue(scoped.configurationProjectId === projectId &&
    !scoped.configRecords.some(r => r.collection === 'chain' && r.key === 'common-default'), 'native_settings_required')
  const budget = Number(scoped.settings.find(item => item.key === 'injection.perPromptBytes')?.value ?? 1600)
  requireValue(Number.isSafeInteger(budget) && budget > 0, 'invalid_budget')
  return { schemaVersion: 'tcrn.recall-candidates.v1', workspaceId: state.metadata.workspaceId,
    headEventHash: state.headEventHash, version: state.version, governanceReview: verifyGovernance(state, projectId),
    perPromptBytes: budget, knowledgeReasonCode: 'KNOWLEDGE_LIST_READY', userKnowledgeReasonCode: 'KNOWLEDGE_LIST_READY' }
}

// A library proof covers the local and user stores. Keep the original card
// objects here: imported cards can carry non-serializable scope bindings.
export async function readGenerationSource(binding, device, at, proof) {
  const root = binding.libraryPath
  const workspaceId = binding.libraryId
  const current = proof ?? await sourceProof(binding, device)
  const source = await readRecallAuthority(root, true)
  const { state, authority } = source
  requireValue(state.metadata.workspaceId === workspaceId && state.headEventHash &&
    !state.library?.rejectedEvents?.length, 'unverified_library')
  requireValue(!recallMetadataOnly(state.settings), 'native_settings_required')
  const all = await cards(root, false, at, authority)
  const user = await cards(root, true, at, authority)
  const expires = Math.min(expiry(all), expiry(user))
  requireValue(current(), 'snapshot_changed')
  return { root, workspaceId, at, proof: current, source, all, user, expires }
}

// Reapply the target's own scope, shadowing, settings and mandatory review
// before constructing its candidates. A peer projection is never a source.
export function projectGeneration(snapshot, projectId, at = snapshot.at) {
  const { root, workspaceId, proof: current, source, all, user } = snapshot
  const { state } = source
  const instant = Date.parse(at)
  requireValue(instant >= Date.parse(snapshot.at) && instant <= snapshot.expires, 'snapshot_changed')
  const header = targetHeader(state, projectId)
  const projects = state.projects.filter(p => !p.tombstone)
  const live = new Set(projects.map(p => p.id))
  const roles = all.filter(c => c.scope === 'role')
  const local = all.filter(c => c.scope !== 'role' || intrinsicScopeMatchesProject(c, projectId))
  const ids = new Set(local.map(card => card.id))
  const metadata = [...local, ...user.filter(card => !ids.has(card.id))]
  const targets = [{ projectId, header }]
  for (const id of [null, ...live]) {
    if (id === projectId || roles.some(card => intrinsicScopeMatchesProject(card, id) !== ids.has(card.id))) continue
    try {
      targets.push({ projectId: id, header: targetHeader(state, id) })
    } catch (error) {
      // An unrelated unsupported target must do its own full read.
      if (!['governance_incomplete', 'native_settings_required', 'invalid_budget'].includes(error.message)) throw error
    }
  }
  const work = state.work.filter(item => !item.tombstone && (!item.projectId || live.has(item.projectId)) &&
    RECALL_INDEXED_WORK_KINDS.includes(item.kind))
  const minutes = minutesView(state, 'all').filter(item => !item.projectId || live.has(item.projectId))
  const view = projectKnowledge({ workspaceId, head: state.headEventHash, at, projects,
    tools: state.tools ?? [], minutes, work, cards: metadata }, { secondaryIndexes: false })
  for (const card of metadata) {
    const ref = card.scope === 'user' ? 'user/' + card.id : card.id
    const row = view.byRef.get(ref)
    row.bodyBytes = card.bodyBytes
    row.bodySha256 = card.bodySha256
    if (card.stalenessPolicy?.maximumAgeDays != null && card.lastVerified && card.freshnessState !== 'unknown') {
      row.lastVerified = card.lastVerified
      row.maximumAgeDays = card.stalenessPolicy.maximumAgeDays
    }
  }
  const expires = Math.min(expiry(metadata), view.expires)
  const valid = (now = Date.now()) => now >= instant && now <= expires && current()
  requireValue(valid(), 'snapshot_changed')
  const coverage = { minutes: minutes.length, work: work.length, project: header.knowledgeReasonCode,
    user: header.userKnowledgeReasonCode, eligible: view.candidates.filter(c => c.status === 'valid').length }
  return { data: { projectId, workspaceId, root, epoch: current.key, expires, pool: view.candidates, coverage,
    targets, header }, valid, source, proof: current }
}

export async function generationSource(binding, device, at, proof) {
  const snapshot = await readGenerationSource(binding, device, at, proof)
  return projectGeneration(snapshot, binding.entry.projectId ?? null)
}

export async function buildGeneration(binding, device, at, proof) {
  const view = await generationSource(binding, device, at, proof)
  const gen = prepare(view.data, view.valid)
  gen.readBatch = createBodyReader(gen, { device, source: view.source, proof: view.proof })
  return gen
}

// An authenticated publication is a complete replacement. Reconcile against
// the previous snapshot by ref, including changes that retain their revision
// (withdrawal, successor, alias, and validity transitions). No old view mutates.
export function prepare(data, valid, previous, { resident = Boolean(previous) } = {}) {
  const start = performance.now()
  requireValue(!previous || previous.workspaceId === data.workspaceId, 'scope_mismatch')
  const byRef = new Map()
  const hits = new Map()
  const eligible = []
  const delta = { added: 0, updated: 0, removed: 0, reused: 0 }
  const changed = []
  const retired = []
  const order = resident && constraintOrder(previous?.constraints)
  const pool = Object.freeze(data.pool.map(candidate => {
    const ref = candidate.ref
    requireValue(!byRef.has(ref), 'ambiguous_ref')
    const old = previous?.byRef.get(ref)
    const reuse = old && old.revision === candidate.revision && isDeepStrictEqual(old, candidate)
    const row = reuse ? old : Object.freeze(candidate)
    if (reuse) {
      delta.reused++
    } else {
      if (old) {
        delta.updated++
        retired.push(old)
      } else delta.added++
      changed.push(row)
    }
    if (row.status === 'valid') {
      hits.set(ref, reuse ? previous.hits.get(ref) : null)
      eligible.push(row)
    }
    if (order) order.observe(row)
    byRef.set(ref, row)
    return row
  }))
  delta.removed = (previous?.byRef.size ?? 0) - delta.reused - delta.updated
  if (delta.removed) {
    for (const [ref, row] of previous.byRef) if (!byRef.has(ref)) retired.push(row)
  }
  const gen = { ...data, pool, eligible: Object.freeze(eligible), byRef, valid, hits, delta }
  const indexStart = performance.now()
  delta.reconcileMs = indexStart - start
  for (const [ref, hit] of candidateHits(changed)) hits.set(ref, hit)
  if (resident) {
    gen.constraints = maintainConstraints(gen, previous, changed, retired, order)
    maintainRecallIndex(gen, previous, changed, retired)
    delta.indexMs = performance.now() - indexStart
  } else {
    // A one-shot or restored reader can still build from the full snapshot.
    gen.constraints = compileConstraints(pool, byRef)
  }
  return gen
}

export function publication({ projectId, workspaceId, epoch, expires, pool, coverage, header, targets }) {
  // No library path, full workspace, engine authority, private bodies or labels cross this boundary.
  return { projectId, workspaceId, epoch, expires: Number.isFinite(expires) ? expires : null,
    pool, coverage, header, ...(targets && { targets }) }
}
