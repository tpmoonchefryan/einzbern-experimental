// SPDX-License-Identifier: Apache-2.0
import { requireValue } from '../runtime/contract.mjs'

const pools = new WeakMap()
const references = new WeakMap()

// A generation already contains one verified library. Its current project
// controls the review context, never the list of possible draft matches.
// The separately bound user store is not part of that library.
export function forAdvice(generation, kind) {
  requireValue(kind === 'minutes' || kind === 'card', 'invalid_write_kind')
  // A resident may expose several target headers over one immutable list.
  // Reuse its exact array identity for the worker's prepared projection.
  const { eligible, workspaceId } = generation
  const key = generation.indexScope && Object.isFrozen(eligible) ? eligible : generation
  if (!pools.has(key)) pools.set(key, { workspaceId, kinds: new Map() })
  const cache = pools.get(key)
  requireValue(cache.workspaceId === workspaceId, 'knowledge_workspace_mismatch')
  if (!cache.kinds.has(kind)) {
    const rows = []
    const byRef = new Map()
    for (const row of eligible) {
      requireValue(!row.source?.workspaceId || row.source.workspaceId === workspaceId, 'knowledge_workspace_mismatch')
      if (row.kind !== kind || row.scope === 'user' || row.ref?.startsWith('user/') ||
          row.status !== undefined && row.status !== 'valid') continue
      requireValue(!byRef.has(row.ref), 'ambiguous_ref')
      rows.push(row)
      byRef.set(row.ref, row)
    }
    references.set(rows, byRef)
    cache.kinds.set(kind, Object.freeze(rows))
  }
  return cache.kinds.get(kind)
}

const negative = /^(?:(?:do not|don't|never|avoid|must not)\s+|禁止|不要|不得|不可)/iu

// Compare individual visible statements. Do not collapse numbers, identifier
// case, negation, argument order or separate conditions into a bag of words.
function statements(text) {
  return text.split(/\r?\n/u).map((line, index) => {
    const value = line.normalize('NFC').trim().replace(/\s+/gu, ' ')
      .replace(/(--[\w-]+)=/gu, '$1 ').replace(/[。.]$/u, '')
    const claim = value.replace(negative, '').replace(/^(?:允许|可以)/u, '').trim().toLowerCase()
    return { value, index, claim, negative: negative.test(value) }
  }).filter(item => item.value)
}

function options(lines) {
  const result = new Map()
  for (const { value, negative } of lines) {
    for (const [, name, argument] of value.matchAll(/(?:^|[^\w-])(--[\w-]+) ([\w./:-]+)/gu)) {
      const prior = result.get(name)
      if (prior === undefined) result.set(name, { argument, negative })
      else if (!prior || prior.argument !== argument || prior.negative !== negative) result.set(name, null)
    }
  }
  return result
}

function opposed(source, facts) {
  const positive = new Set()
  const prohibited = new Set()
  for (const old of source) (old.negative ? prohibited : positive).add(old.claim)
  return facts.some(line => (line.negative ? positive : prohibited).has(line.claim))
}

function relationTo(row, draft) {
  const source = statements(row.text)
  const title = statements(row.title ?? '')[0]?.value
  const subject = draft.length > 1 && draft[0].value === title
  const facts = subject ? draft.slice(1) : draft
  // A title alone says nothing about the method or the observed outcome.
  const sourceFacts = source.filter(line => row.kind !== 'card' || line.value !== title)
  const known = new Set(sourceFacts.map(line => line.value))
  const covered = facts.filter(line => known.has(line.value))
  const coveredLines = [...(subject ? [draft[0].index] : []), ...covered.map(line => line.index)]
  const separate = { relation: 'coexist', coveredLines: [] }
  if (Object.keys(row.conditions ?? {}).length || row.roleScopes?.length) return separate
  // Experience drafts put their subject first. A repeated success message
  // on a different topic is not evidence that the new experience was saved.
  if (row.kind === 'card' && draft.length > 1 && !subject && !known.has(draft[0].value) &&
      !commonSubject(title, [draft[0]])) return separate
  if (covered.length === facts.length) return { relation: 'duplicate', coveredLines }
  if (opposed(sourceFacts, facts)) return { relation: 'conflict', coveredLines }

  // A shared switch alone can belong to unrelated tools. Require a second
  // anchor in the subject or an exact shared claim before linking a change.
  const existing = options(sourceFacts)
  const proposed = options(facts)
  let shared = false
  if (subject || covered.length || commonSubject(title, draft) || sameOptionPhrase(sourceFacts, facts)) {
    for (const [name, choice] of proposed) {
      const prior = existing.get(name)
      if (prior === undefined) continue
      if (!prior || !choice) return separate
      if (prior.argument === choice.argument && prior.negative !== choice.negative)
        return { relation: 'conflict', coveredLines }
      if (prior.argument !== choice.argument) {
        if (prior.negative || choice.negative) return separate
        return { relation: 'conflict', coveredLines }
      }
      shared = true
    }
  }
  if (covered.length || shared) return { relation: 'supplement', coveredLines }
  return separate
}

function sameOptionPhrase(source, facts) {
  const template = line => line.value.replace(/(--[\w-]+) [\w./:-]+/gu, '$1')
  const templates = new Set(source.map(template))
  return facts.some(line => templates.has(template(line)))
}

function commonSubject(title, draft) {
  if (!title) return false
  const terms = text => text.toLowerCase().match(/[a-z0-9_-]{3,}|\p{Script=Han}{2,}/gu) ?? []
  const input = new Set(draft.flatMap(line => terms(line.value)))
  const shared = new Set(terms(title).filter(term => input.has(term) && !/^(for|the|and|with|using)$/u.test(term)))
  return shared.size >= 2
}

// The model's abstention, per-card support check and top-three cutoff have
// already run. Classifying the proposed links must never introduce a new ref.
export function draftSuggestions(pool, query, selected) {
  requireValue(Array.isArray(selected) && selected.length <= 3 && new Set(selected).size === selected.length,
    'invalid_advice')
  if (!selected.length) return { suggestions: [], relations: [] }
  const byRef = references.get(pool) ?? new Map(pool.map(row => [row.ref, row]))
  requireValue(byRef.size === pool.length, 'ambiguous_ref')
  const draft = statements(query)
  requireValue(draft.length > 0, 'invalid_request')
  const relations = selected.map(ref => {
    const row = byRef.get(ref)
    requireValue(row?.status === 'valid' && row.scope !== 'user' && !ref.startsWith('user/') &&
      ['minutes', 'card'].includes(row.kind) && row.revision, 'invalid_advice')
    return { ref, revision: row.revision, projectIds: [...(row.projectIds ?? [])], ...relationTo(row, draft) }
  })
  return { suggestions: [...selected], relations }
}
