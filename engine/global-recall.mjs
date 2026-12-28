// SPDX-License-Identifier: Apache-2.0
import { candidateHits, compileConstraints, deliver } from './delivery.mjs'
import { requireValue } from '../runtime/contract.mjs'

const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const generic = new Set(['what', 'which', 'how', 'when', 'does', 'with', 'from', 'use', 'the', 'this',
  'that', 'for', 'and', 'are', 'can', 'should', 'please', 'que', 'qué', 'です', 'ます', '什么', '哪个', '怎么'])
const identifiers = /[\p{L}\p{N}_]+(?:[-_.:/#][\p{L}\p{N}_]+)*/gu
const namespaceOf = id => id.match(/^[\p{L}][\p{L}\p{N}]*[-_:/#](?=[\p{L}\p{N}])/u)?.[0]
const cjk = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+)/u
const related = /\b(?:relat\w*|paired|linked|connect\w*|associat\w*|depend\w*|asociad\w*|lié\w*)\b|关联|相关|配套|连接|依赖|绑定|関連|接続|対応|연결/iu
const typeHints = {
  fact: /\b(?:fact|value|version)\b|事实|数值|版本/iu,
  experience: /\b(?:experience|lesson|procedure|troubleshoot)\b|经验|排查|处理方法/iu,
  decision: /\b(?:decision|approved|decided)\b|决定|决议|批准/iu,
  state: /\b(?:status|current|state)\b|状态|当前|现行/iu,
  event: /\b(?:event|happened|incident)\b|事件|发生|事故/iu,
}

function tokens(text) {
  const result = new Set()
  for (const part of text.split(cjk)) {
    if (cjk.test(part)) {
      const characters = Array.from(part)
      for (let i = 1; i < characters.length; i++) {
        const pair = characters[i - 1] + characters[i]
        if (!generic.has(pair)) result.add(pair)
      }
    } else {
      for (const word of part.match(identifiers) ?? []) {
        if (word.length > 1 && !generic.has(word)) result.add(word)
      }
    }
  }
  return result
}

function add(map, key, ref) {
  if (!key) return
  const list = map.get(key)
  if (list) {
    if (list.at(-1) !== ref) list.push(ref)
  } else map.set(key, [ref])
}

function describe(row) {
  const { ref, revision, kind, source, time, projectIds, types, entityIds, conditions, relations } = row
  return { ref, revision, kind, source, time, projectIds, types, entityIds, conditions, relations }
}

// The reader keeps an unchanged frozen row by identity across generations.
// A new status, alias or edge gets a new row even if its revision is unchanged.
const tokenCache = new WeakMap()
function lexicalFields(row) {
  const cached = tokenCache.get(row)
  if (cached) return cached
  const names = [row.title, ...(row.aliases ?? [])]
  if (row.key && row.key !== row.ref) names.push(row.key)
  const fields = {
    names: names.filter(Boolean).map(normalize),
    words: tokens(normalize([...names, row.text, ...(row.tags ?? [])].join(' '))),
  }
  if (Object.isFrozen(row)) tokenCache.set(row, fields)
  return fields
}

// All modes see the same authority-approved pool. Labels only adjust scores
// after the query supplies independent lexical, semantic or relationship evidence.
export function createRecallIndex(view, mode = 'hybrid') {
  requireValue(['none', 'type', 'entity', 'hybrid'].includes(mode), 'invalid_recall_index')
  const pool = view.candidates ?? view.pool
  const byRef = view.byRef ?? new Map(pool.map(row => [row.ref, row]))
  requireValue(byRef.size === pool.length, 'ambiguous_ref')
  const hits = view.hits ?? candidateHits(pool)
  const constraints = view.constraints ?? compileConstraints(pool, byRef)
  const lexical = new Map()
  const aliases = new Map()
  const useEntities = mode === 'entity' || mode === 'hybrid'
  const entities = useEntities && new Map()
  const namespaces = new Set()
  const incoming = useEntities && new Map()
  const classes = (mode === 'type' || mode === 'hybrid') && new Map()
  for (const row of pool) {
    requireValue(!row.source?.workspaceId || row.source.workspaceId === view.workspaceId, 'scope_mismatch')
    if (!hits.has(row.ref)) continue
    const { ref } = row
    const { names, words } = lexicalFields(row)
    for (const name of names) add(aliases, name, ref)
    for (const word of words) add(lexical, word, ref)
    if (classes) {
      for (const type of row.types ?? []) {
        if (!classes.has(type)) classes.set(type, new Set())
        classes.get(type).add(ref)
      }
    }
    if (useEntities) {
      for (const id of row.entityIds ?? []) {
        const key = normalize(id)
        const namespace = namespaceOf(key)
        if (namespace) namespaces.add(namespace)
        add(entities, key, ref)
      }
      for (const link of row.relations ?? []) {
        if (link.type !== 'entity') add(incoming, link.ref, ref)
      }
    }
  }

  function neighbors(ref) {
    const row = byRef.get(ref)
    const links = new Set(incoming.get(ref))
    for (const link of row.relations ?? []) {
      if (link.type !== 'entity') links.add(link.ref)
    }
    if (row.kind === 'project' || row.kind === 'tool') {
      for (const id of entities.get(normalize(ref)) ?? []) links.add(id)
    }
    links.delete(ref)
    return [...links].filter(id => hits.has(id))
  }

  // A complete identifier from a known namespace is independent evidence.
  // Ordinary words, partial names and multiple current owners are inconclusive.
  function entityEvidence(query) {
    if (!namespaces.size) return
    const terms = [...tokens(normalize(query))].filter(term => namespaces.has(namespaceOf(term)))
    if (terms.length !== 1) return
    const [term] = terms
    const owners = entities.get(term)
    if (!owners && !lexical.has(term) && /[\d:/#]/u.test(term)) {
      return { selected: [], reason: 'entity_not_found' }
    }
    if (owners?.length !== 1) return
    const [ref] = owners
    const links = related.test(query) ? neighbors(ref) : []
    if (links.length > 1) return
    return { selected: [...links, ref], reason: links.length ? 'entity_link' : 'exact_entity' }
  }

  function rank({ query, projectId, types, entityIds = [], semantic = [], semanticOnly = false }, hard, timing) {
    let start = timing && performance.now()
    const scores = new Map()
    const boost = (ref, weight) => {
      if (hits.has(ref)) scores.set(ref, (scores.get(ref) ?? 0) + weight)
    }
    const semanticRefs = new Set()
    for (const { ref, revision } of semantic) {
      requireValue(hits.has(ref) && byRef.get(ref).revision === revision, 'unknown_ref_or_revision')
      if (semanticRefs.has(ref)) continue
      semanticRefs.add(ref)
      boost(ref, 8 / semanticRefs.size)
    }
    const text = normalize(query)
    if (!semanticOnly) {
      const words = tokens(text)
      // A literal product/issue code has much higher specificity than
      // neighbouring words like "status". Never guess a different code.
      const codes = [...words].filter(word => /\d/u.test(word) && /\p{L}/u.test(word) && /[-_.:/#]/u.test(word))
      const terms = codes.length ? codes : [...words]
      for (const ref of aliases.get(text) ?? []) boost(ref, 24)
      for (const word of terms) {
        const found = lexical.get(word) ?? []
        const weight = Math.log1p(hits.size / Math.max(1, found.length))
        for (const ref of found) boost(ref, weight)
      }
      if (timing) {
        timing.lexicalMs = performance.now() - start
        start = performance.now()
      }
      if (useEntities) {
        for (const word of terms) for (const ref of entities.get(word) ?? []) boost(ref, 10)
        for (const id of entityIds) for (const ref of entities.get(normalize(id)) ?? []) boost(ref, 10)
        if (related.test(text)) {
          // Expand one hop from direct matches only. Cycles and a many-to-one
          // project membership cannot turn this into a transitive traversal.
          const max = [...scores.values()].reduce((a, b) => Math.max(a, b), 0)
          const seeds = new Set(hard.pins)
          for (const [ref, score] of scores) if (score === max) seeds.add(ref)
          for (const ref of seeds) for (const link of neighbors(ref)) boost(link, max + 2)
        }
        if (timing) {
          timing.associationMs = performance.now() - start
          start = performance.now()
        }
      }
      const hints = classes && (types ?? Object.keys(typeHints).filter(type => typeHints[type].test(text)))
      for (const ref of scores.keys()) {
        const row = byRef.get(ref)
        if (projectId && row.projectIds?.includes(projectId)) boost(ref, 0.25)
        if (classes && hints.some(type => classes.get(type)?.has(ref))) boost(ref, 0.5)
      }
    }
    const ordered = [...scores].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    const selected = []
    const threshold = (ordered[0]?.[1] ?? 0) * 0.45
    for (const [ref, score] of ordered) {
      if (score >= threshold || semanticRefs.has(ref)) selected.push(ref)
    }
    if (timing) timing.rankMs = performance.now() - start
    return { selected, ranked: scores.size }
  }

  function search(request) {
    const { query, limit = 8, budget = 1600 } = request
    requireValue(typeof query === 'string' && query.trim() && Number.isSafeInteger(limit) && limit > 0 &&
      Number.isSafeInteger(budget) && budget >= 0, 'invalid_request')
    const hard = constraints(query)
    const blocked = hard.unresolved.length || hard.named.length && !hard.pins.length
    const timing = request.profile ? { lexicalMs: null, associationMs: null, rankMs: null } : null
    const ranking = blocked ? { selected: [], ranked: 0 } : rank(request, hard, timing)
    const start = timing && performance.now()
    let result
    let withheld
    try {
      requireValue(!hard.unresolved.length, 'unresolved_successor')
      result = deliver(hits, hard, ranking.selected, budget, limit)
    } catch (error) {
      if (!['mandatory_over_budget', 'mandatory_exceeds_limit', 'unresolved_successor'].includes(error.message)) throw error
      withheld = error.message
      result = { refs: [], context: [], bytes: 0, decisions: [] }
    }
    const references = result.refs.map(ref => describe(byRef.get(ref)))
    if (timing) timing.packMs = performance.now() - start
    return {
      ...result, ...(withheld && { withheld }), references, ...(timing && { timing }),
      recallCounts: { registered: pool.length, eligible: hits.size, ranked: ranking.ranked,
        mandatory: hard.pins.length, delivered: result.refs.length },
      reasonCode: result.refs.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT',
    }
  }
  function fuse(query, projectId, chosen, hard) {
    const semantic = chosen.map(ref => ({ ref, revision: byRef.get(ref)?.revision }))
    return rank({ query, projectId, semantic }, hard)
  }
  return { mode, search, fuse, entityEvidence, references: refs => refs.map(ref => describe(byRef.get(ref))) }
}

const indexes = new WeakMap()
export function recallIndex(generation) {
  const pool = generation.pool ?? generation.candidates
  const cached = indexes.get(pool)
  if (cached) {
    requireValue(cached.workspaceId === generation.workspaceId, 'scope_mismatch')
    return cached.index
  }
  const index = createRecallIndex(generation)
  indexes.set(pool, { index, workspaceId: generation.workspaceId })
  return index
}

export function nativeRecall(generation, request) {
  requireValue(generation.valid(), 'snapshot_changed')
  const { header, projectId } = generation
  const review = header.governanceReview
  requireValue(review?.reasonCode !== 'GOVERNANCE_INCOMPLETE', 'governance_incomplete')
  requireValue(request.host === 'cli' || !review?.references?.length, 'targeted_review')
  const { context, references, recallCounts, reasonCode, withheld } = recallIndex(generation).search({
    query: request.query, projectId, limit: request.limit, budget: header.perPromptBytes,
  })
  requireValue(generation.valid(), 'snapshot_changed')
  return { ...header, context, references, recallCounts, reasonCode, ...(withheld && { withheld }) }
}
