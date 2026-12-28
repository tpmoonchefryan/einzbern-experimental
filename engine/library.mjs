import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { RECALL_INDEXED_WORK_KINDS } from '../.baselines/einzbern/dist/build/packages/core/src/recall.js'
import { intrinsicScopeMatchesProject } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-scope.js'
import { ReplayError, requireValue } from '../runtime/contract.mjs'
import { projectKnowledge } from './knowledge-view.mjs'
import { recallBinding } from './recall-binding.mjs'

const execute = promisify(execFile)
const engine = join(process.env.EINZBERN_HOME || join(homedir(), '.einzbern'), 'engine', 'einzbern.mjs')
const lists = new Set(['project-list', 'minutes-list', 'work-list', 'knowledge-list'])
const allowed = new Set(['library-resolve', 'rule-list', 'recall', 'recall-read', ...lists])
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export async function installed(verb, args, cwd) {
  requireValue(allowed.has(verb), 'read_only')
  let stdout
  try {
    const response = await execute(process.execPath, [engine, verb, ...args], {
      cwd, maxBuffer: 64 * 1024 * 1024, timeout: 60000, killSignal: 'SIGKILL',
      // The stand-alone replay must still compare against the unmodified ranking policy.
      env: { ...process.env, EMX_NATIVE_RECALL: '1' },
    })
    stdout = response.stdout
  } catch (error) {
    for (const message of [error.stdout, error.stderr]) {
      try {
        const { reasonCode } = JSON.parse(message)
        if (/^[A-Z_0-9]+$/u.test(reasonCode)) throw new ReplayError(reasonCode)
      } catch (parsed) {
        if (parsed instanceof ReplayError) throw parsed
      }
    }
    throw new ReplayError('engine_unavailable')
  }
  let result
  try {
    result = JSON.parse(stdout)
  } catch {
    throw new ReplayError('invalid_engine_response')
  }
  requireValue(result?.ok !== false, result?.reasonCode ?? 'engine_read_failed')
  return result
}

export async function openLibrary(cwd = process.cwd(), read = installed, bind = recallBinding) {
  const binding = await bind(cwd)
  requireValue(binding.libraryId && binding.libraryPath && binding.entry, 'unresolved_binding')
  const projectId = binding.entry.projectId ?? null
  const workspace = ['--workspace', binding.libraryPath]
  const project = projectId ? [...workspace, '--project-id', projectId] : workspace
  return {
    projectId, workspaceId: binding.libraryId, path: binding.libraryPath,
    invoke: (verb, flags, user = false) =>
      read(verb, [...(user || lists.has(verb) ? workspace : project), ...flags], cwd),
    native: (query, at, flags = []) => read('recall', [...project, '--at', at, '--query', query,
      '--view', 'candidates', ...flags], cwd),
    verify: (item, head, at) => read('recall-read', [...workspace, '--at', at, '--target-project-id', projectId,
      '--governance-project-id', item.sourceProjectId, '--head-event-hash', head, '--refs', item.ref], cwd),
  }
}

export async function verifyReview(library, response, at) {
  const review = response.governanceReview
  requireValue(response.schemaVersion === 'tcrn.recall-candidates.v1' && response.workspaceId === library.workspaceId &&
    response.headEventHash && review?.targetProjectId === library.projectId &&
    Array.isArray(review.references), 'unresolved_review')
  if (review.reasonCode === 'NO_TARGETED_DECISIONS' && !review.references.length) return
  requireValue(review.reasonCode === 'GOVERNANCE_REVIEW_REQUIRED' && review.references.length, 'unresolved_review')
  for (const item of review.references) {
    const verified = await library.verify(item, response.headEventHash, at)
    const matches = verified.source?.libraryId === library.workspaceId && verified.target?.libraryId === library.workspaceId &&
      verified.source.projectId === item.sourceProjectId && verified.target.projectId === library.projectId &&
      verified.decision?.ref === item.ref && verified.decision.status === 'valid'
    requireValue(matches && verified.headEventHash === response.headEventHash &&
      verified.reasonCode === 'GOVERNANCE_READY', 'unresolved_review')
  }
}

async function cards(library, at, scope, reason, head) {
  if (reason !== 'KNOWLEDGE_LIST_READY') return { records: [], reason: reason ?? 'unknown' }
  const records = []
  let snapshot
  for (;;) {
    const page = await library.invoke('knowledge-list', ['--scope', scope, '--at', at,
      '--offset', String(records.length), '--limit', '100'], scope === 'user')
    requireValue(page.reasonCode === 'KNOWLEDGE_LIST_READY' && page.snapshot &&
      (!snapshot || page.snapshot === snapshot) && page.offset === records.length, 'knowledge_changed')
    if (scope !== 'user' && page.sourceVersion) {
      requireValue(page.sourceVersion.workspaceId === library.workspaceId &&
        page.sourceVersion.headEventHash === head, 'snapshot_changed')
    }
    snapshot = page.snapshot
    records.push(...page.records)
    if (!page.truncated) {
      requireValue(records.length === page.total, 'incomplete_cards')
      return { snapshot, records, reason }
    }
    requireValue(page.records.length && records.length < page.total, 'incomplete_cards')
  }
}

export async function cardState(library, native, at) {
  const project = await cards(library, at, 'project', native.knowledgeReasonCode, native.headEventHash)
  const user = await cards(library, at, 'user', native.userKnowledgeReasonCode)
  // The cursor includes the query instant. Compare it within the same read only.
  return {
    project, user, cursor: digest([project.snapshot, user.snapshot]),
    revision: digest([project.reason, project.records, user.reason, user.records]),
  }
}

async function listRows(library, head, verb, flags = []) {
  const records = []
  let total
  for (;;) {
    const page = await library.invoke(verb, [...flags, '--offset', String(records.length), '--limit', '100'])
    requireValue(page.workspaceId === library.workspaceId && page.headEventHash === head, 'snapshot_changed')
    total ??= page.total
    requireValue(page.total === total && Array.isArray(page.records), 'incomplete_snapshot')
    records.push(...page.records)
    if (!page.truncated) {
      requireValue(records.length === total, 'incomplete_snapshot')
      return records
    }
    requireValue(page.records.length && records.length < total, 'incomplete_snapshot')
  }
}

function visibleCards(knowledge, projectId) {
  const cards = []
  const ids = new Set()
  for (const scope of ['project', 'user']) {
    for (const entry of knowledge[scope].records) {
      const card = entry.metadata ?? entry
      requireValue(scope === 'user' ? card.scope === 'user' :
        ['project', 'role', 'workspace'].includes(card.scope), 'scope_mismatch')
      if (card.scope === 'role' && !intrinsicScopeMatchesProject(card, projectId)) continue
      if (scope === 'user' && ids.has(card.id)) continue
      if (scope === 'project') ids.add(card.id)
      cards.push(entry)
    }
  }
  return cards
}

export async function snapshot(library, native, at, cache) {
  await verifyReview(library, native, at)
  const head = native.headEventHash
  const key = library.workspaceId + '/' + library.projectId + '/' + head
  const knowledge = await cardState(library, native, at)
  if (cache?.key === key && knowledge.revision === cache.snapshot.cardRevision &&
      Date.parse(at) >= Date.parse(cache.snapshot.at) && Date.parse(at) <= cache.snapshot.expires) {
    return { ...cache.snapshot, cursor: knowledge.cursor }
  }
  const [projects, minutes, work] = await Promise.all([
    listRows(library, head, 'project-list'),
    listRows(library, head, 'minutes-list', ['--status', 'all']),
    listRows(library, head, 'work-list'),
  ])
  const registered = new Set(projects.map(row => row.id))
  const known = row => !row.projectId || registered.has(row.projectId)
  requireValue(minutes.every(known) && work.every(known), 'scope_mismatch')
  const result = assemble(library, head, minutes, work, knowledge, { projects, at })
  if (cache) Object.assign(cache, { key, snapshot: result })
  return result
}

export function assemble(library, head, minutes, work, knowledge, options = {}) {
  if (library.workspaceId) {
    const view = projectKnowledge({ workspaceId: library.workspaceId, head, minutes,
      projects: options.projects, at: options.at ?? new Date().toISOString(),
      work: work.filter(item => RECALL_INDEXED_WORK_KINDS.includes(item.kind)),
      cards: visibleCards(knowledge, library.projectId) })
    return {
      ...view, projectId: library.projectId, cardRevision: knowledge.revision, cursor: knowledge.cursor,
      coverage: { projects: options.projects?.length ?? 0, minutes: minutes.length, work: work.length,
        project: knowledge.project.reason, user: knowledge.user.reason, registered: view.candidates.length,
        eligible: view.candidates.filter(c => c.status === 'valid').length },
    }
  }
  // Preserve the original .5 projection for offline evaluation fixtures
  // that have no workspace authority, time or library binding.
  const candidates = []
  for (const record of minutes) {
    for (const d of record.decisions) {
      requireValue(['valid', 'obsolete'].includes(d.status), 'unknown_decision_state')
      candidates.push({
        ref: record.id + '#D' + d.number, revision: digest(d), status: d.status,
        key: record.externalKey ?? record.id, kind: 'minutes', title: d.title || record.title || record.id,
        text: d.text, successor: d.supersededBy?.decision ?? null,
      })
    }
  }
  for (const item of work) {
    if (item.tombstone || !RECALL_INDEXED_WORK_KINDS.includes(item.kind)) continue
    candidates.push({
      ref: item.id, key: item.externalKey ?? item.id, revision: String(item.revision),
      kind: 'work', recordKind: item.kind, state: item.status, status: 'valid',
      title: item.title || item.externalKey || item.id, text: [item.title, item.summary].filter(Boolean).join('\n'),
      decidedIn: item.relations?.forward?.decidedIn ?? [],
    })
  }
  for (const scope of ['project', 'user']) {
    for (const entry of knowledge[scope].records) {
      const card = entry.metadata ?? entry
      requireValue(scope === 'user' ? card.scope === 'user' :
        ['project', 'role', 'workspace'].includes(card.scope) &&
        intrinsicScopeMatchesProject(card, library.projectId), 'scope_mismatch')
      candidates.push({
        ref: scope === 'user' ? 'user/' + card.id : card.id, revision: digest(card), kind: 'card',
        key: card.externalKey, title: card.subject, status: 'valid', scope,
        text: [card.subject, card.summary, card.snippet].filter(Boolean).join('\n'),
        ...(card.linkedWorkIds === undefined ? {} : { linkedWorkIds:card.linkedWorkIds }),
        // Relative file citations are provenance, not decision relations. Match
        // core knowledge sourceReferenceIsFile; keep every non-file locator
        // and all typed decision IDs so an own relation still vetoes a vote.
        decidedIn: [...(card.sourceReferences ?? []).filter(ref =>
          ref.includes('://') || /^[a-z][a-z0-9+.-]*:/iu.test(ref)), ...(card.linkedDecisionIds ?? [])],
      })
    }
  }
  const result = {
    head, projectId: library.projectId, candidates, cardRevision: knowledge.revision, cursor: knowledge.cursor,
    coverage: { minutes: minutes.length, work: work.length, project: knowledge.project.reason,
      user: knowledge.user.reason, eligible: candidates.filter(c => c.status === 'valid').length },
  }
  return result
}

export async function recheck(library, before, query, at, flags = []) {
  const current = await library.native(query, at, flags)
  await verifyReview(library, current, at)
  if (current.headEventHash !== before.head) return { current, changed: true }
  const cards = await cardState(library, current, at)
  return { current, changed: cards.cursor !== before.cursor || cards.revision !== before.cardRevision }
}
