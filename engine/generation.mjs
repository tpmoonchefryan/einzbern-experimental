import { readRecallAuthority } from '../.baselines/einzbern/dist/build/packages/core/src/recall-authority.js'
import { effectiveProjectState } from '../.baselines/einzbern/dist/build/packages/core/src/project-state-read.js'
import { minutesView } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { decidedInOf } from '../.baselines/einzbern/dist/build/packages/core/src/work-relations.js'
import { governanceDecisions, governanceReview, recallMetadataOnly } from '../.baselines/einzbern/dist/build/packages/core/src/recall-inputs.js'
import { listKnowledgeMetadataFast } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-read.js'
import { candidateHits, compileConstraints } from './delivery.mjs'
import { assemble } from './library.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { sourceProof } from './identity.mjs'

async function cards(root, projectId, at, authority) {
  const records = []
  let snapshot
  for (;;) {
    const query = { at, limit: Number.MAX_SAFE_INTEGER, offset: records.length, ...(projectId ? { projectId } : { scope: 'user' }) }
    const result = await listKnowledgeMetadataFast(root, query, authority)
    requireValue(result.reasonCode === 'KNOWLEDGE_LIST_READY' && result.snapshot && result.withheldCount === 0 &&
      (!snapshot || snapshot === result.snapshot) && result.offset === records.length, 'cards_incomplete')
    snapshot = result.snapshot
    records.push(...result.records)
    if (!result.truncated) {
      requireValue(result.total === records.length, 'cards_incomplete')
      return { reason: result.reasonCode, records }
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
  const review = governanceReview(state, projectId)
  requireValue(review.reasonCode !== 'GOVERNANCE_INCOMPLETE', 'governance_incomplete')
  const libraryId = state.metadata.workspaceId
  for (const { sourceProjectId, ref } of review.references) {
    const entries = governanceDecisions(state, { libraryId, projectId: sourceProjectId }, { libraryId, projectId })
    requireValue(entries.some(d => d.ref === ref && d.status === 'valid'), 'governance_incomplete')
  }
  return review
}

export async function buildGeneration(binding, device, at, proof) {
  const root = binding.libraryPath
  const projectId = binding.entry.projectId
  const workspaceId = binding.libraryId
  const current = proof ?? await sourceProof(binding, device)
  // Get a single fully validated view. Release the authority and the full
  // workspace when this build finishes. Only the scoped projection survives.
  const { state, authority } = await readRecallAuthority(root, true)
  requireValue(state.metadata.workspaceId === workspaceId && state.headEventHash &&
    !state.library?.rejectedEvents?.length, 'unverified_library')
  const scoped = await effectiveProjectState(state, projectId)
  requireValue(scoped.configurationProjectId === projectId &&
    !scoped.configRecords.some(r => r.collection === 'chain' && r.key === 'common-default') &&
    !recallMetadataOnly(state.settings), 'native_settings_required')
  const review = verifyGovernance(state, projectId)
  const knowledge = {
    project: await cards(root, projectId, at, authority),
    user: await cards(root, null, at, authority),
  }
  const expires = expiry([...knowledge.project.records, ...knowledge.user.records])
  const work = scoped.work.filter(item => item.projectId === projectId)
    .map(item => ({ ...item, relations: { forward: { decidedIn: decidedInOf(item) } } }))
  const minutes = minutesView(scoped, 'all').filter(item => item.projectId === projectId)
  const data = assemble({ projectId }, state.headEventHash, minutes, work, knowledge)
  const budget = Number(scoped.settings.find(item => item.key === 'injection.perPromptBytes')?.value ?? 1600)
  requireValue(Number.isSafeInteger(budget) && budget > 0, 'invalid_budget')
  const valid = (now = Date.now()) => now >= Date.parse(at) && now <= expires && current()
  requireValue(valid(), 'snapshot_changed')
  return prepare({ projectId, workspaceId, root, epoch: current.key, expires, pool: data.candidates,
    coverage: data.coverage,
    header: { schemaVersion: 'tcrn.recall-candidates.v1', workspaceId, headEventHash: data.head,
      version: state.version, governanceReview: review, perPromptBytes: budget,
      knowledgeReasonCode: knowledge.project.reason, userKnowledgeReasonCode: knowledge.user.reason } }, valid)
}

export function prepare(data, valid) {
  const pool = Object.freeze(data.pool.map(Object.freeze))
  const eligible = Object.freeze(pool.filter(c => c.status === 'valid'))
  return { ...data, pool, eligible, valid, hits: candidateHits(pool), constraints: compileConstraints(pool) }
}

export function publication({ projectId, workspaceId, epoch, expires, pool, coverage, header }) {
  // No library path, full workspace, engine authority, private bodies or labels cross this boundary.
  return { projectId, workspaceId, epoch, expires: Number.isFinite(expires) ? expires : null,
    pool, coverage, header }
}
