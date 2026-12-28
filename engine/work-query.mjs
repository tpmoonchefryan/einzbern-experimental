// SPDX-License-Identifier: Apache-2.0
import { workContent, WORK_CONTENT_KEY } from '../.baselines/einzbern/dist/build/packages/core/src/work-content.js'
import { effectiveWorkRequirements } from '../.baselines/einzbern/dist/build/packages/core/src/work-requirements.js'
import { workAcceptanceProblems } from '../.baselines/einzbern/dist/build/packages/core/src/work-acceptance.js'
import { workRelations } from '../.baselines/einzbern/dist/build/packages/core/src/work-relations.js'
import { workflowStatus } from '../.baselines/einzbern/dist/build/packages/core/src/work-validation.js'
import { activeLease } from '../.baselines/einzbern/dist/build/packages/core/src/work-lease.js'
import { minutesView } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { requireValue } from '../runtime/contract.mjs'

function summary(row) {
  const { id, externalKey, projectId, kind, revision, title = null } = row
  return { id, externalKey, projectId, kind, revision, title, status: workflowStatus(row) }
}

function matches(rows, query) {
  const text = query.trim().toLowerCase()
  const tokens = new Set(text.match(/work:[a-z0-9]+|[a-z0-9]+(?:[-_.][a-z0-9]+)+/gu))
  const byKey = rows.filter(row => tokens.has(row.id) || tokens.has(row.externalKey.toLowerCase()) ||
    text === row.externalKey.toLowerCase())
  if (byKey.length || [...tokens].some(key => key.startsWith('work:') || /-\d+$/u.test(key))) return byKey
  const exact = rows.filter(row => row.title?.toLowerCase() === text)
  if (exact.length) return exact
  const numbers = new Set(text.match(/\d+/gu))
  if (numbers.size) return rows.filter(row => numbers.has(row.externalKey.match(/\d+$/u)?.[0]))
  return rows.filter(row => row.title &&
    (text.includes(row.title.toLowerCase()) || row.title.toLowerCase().includes(text)))
}

// Apply the same linkage test to each observation separately. A valid sibling
// must not rehabilitate a stale observation of the same acceptance criterion.
function acceptance(work, row, content, codeVersion) {
  if (!content) return { format: 'legacy', acceptanceText: row.extensions['advisory:acceptance']?.value ?? null,
    current: [], historical: [], unresolved: ['structured_acceptance_unavailable'] }
  const options = { done: true, codeVersion: codeVersion ?? content.completion?.codeVersion }
  const unresolved = workAcceptanceProblems(work, row, options)
  const current = [], historical = []
  for (const observation of content.evidence) {
    const { acceptanceId, acceptanceVersion, locator, outcome } = observation
    const single = { ...row, extensions: { ...row.extensions, [WORK_CONTENT_KEY]: {
      ...row.extensions[WORK_CONTENT_KEY], value: { ...content, evidence: [observation] },
    } } }
    const issues = workAcceptanceProblems(work, single, options)
    const prefix = 'acceptance:' + acceptanceId + ':'
    const bound = content.acceptance.some(a => a.id === acceptanceId) &&
      !issues.includes(prefix + 'requirement:unresolved') &&
      (outcome === 'satisfied' ? !issues.includes(prefix + 'evidence:missing') :
        issues.includes(prefix + 'evidence:unresolved'))
    if (bound) current.push(observation)
    else historical.push({ acceptanceId, acceptanceVersion, locator, outcome,
      codeVersion: observation.codeVersion, meaningDigest: observation.meaningDigest ?? null })
  }
  return { format: content.schemaVersion, codeVersion: options.codeVersion ?? null,
    criteria: content.acceptance, current, historical, unresolved, semanticVerification: 'not-performed' }
}

function decisions(state, row, relations, content, requirements) {
  const linked = new Set(relations.forward.decidedIn)
  const sources = [...(content?.sources ?? []), ...requirements.flatMap(r => r.sources)]
  const refs = new Set(sources.filter(s => s.kind === 'decision').map(s => s.locator))
  const result = []
  for (const item of minutesView(state, 'all')) {
    const related = linked.has(item.id) || item.linkedWorkIds.includes(row.id)
    for (const decision of item.decisions) {
      const ref = item.id + '#D' + decision.number
      const cited = refs.has(ref) || refs.has(item.externalKey + '#D' + decision.number)
      if (related || cited) result.push({ ref, cited, title: decision.title ?? item.title,
        status: decision.status, successor: decision.supersededBy?.decision ?? null,
        declaredIn: decision.declaredIn ?? null, targetProjects: decision.targetProjects })
    }
  }
  return result
}

// The caller supplies a single validated library snapshot. Project selection
// narrows the subject. Cross-project edges keep their explicit provenance.
export function queryWork(state, { query, projectId, at = new Date().toISOString(), codeVersion }) {
  requireValue(typeof query === 'string' && query.trim() && Number.isFinite(Date.parse(at)), 'invalid_work_query')
  const live = state.work.filter(row => !row.tombstone)
  const hits = matches(live.filter(row => !projectId || row.projectId === projectId), query)
  const base = { workspaceId: state.metadata.workspaceId, headEventHash: state.headEventHash, at }
  if (hits.length !== 1) return { ...base, reasonCode: hits.length ? 'WORK_QUERY_AMBIGUOUS' : 'WORK_QUERY_NOT_FOUND',
    total: hits.length, candidates: hits.slice(0, 25).map(summary) }
  const [row] = hits
  const byId = new Map(live.map(item => [item.id, item]))
  const edge = id => byId.has(id) ? summary(byId.get(id)) : { id, status: 'missing' }
  const relations = workRelations(state, row.id)
  const content = workContent(row)
  const requirements = effectiveWorkRequirements(state.work, row.id)
  const blockedBy = relations.forward.blockedBy.map(edge)
  const children = live.filter(item => item.parentId === row.id).map(summary)
  return { ...base, reasonCode: 'WORK_QUERY_READY', work: summary(row),
    activeLease: activeLease(state, row.id, at),
    ...(row.status === 'blocked' && { blockedSummary: row.summary ?? null }),
    requirements: requirements.map(({ ref, responsibilities, inherited }) => ({ ref, responsibilities, inherited })),
    allocations: content?.allocations ?? [], parent: row.parentId ? edge(row.parentId) : null,
    children, relations, blockedBy, blocks: relations.reverse.blocks.map(edge),
    openPredecessors: blockedBy.filter(item => !['done', 'validated'].includes(item.status)).map(item => item.id),
    decisions: decisions(state, row, relations, content, requirements),
    acceptance: acceptance(state.work, row, content, codeVersion) }
}
