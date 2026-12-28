// SPDX-License-Identifier: Apache-2.0
import { candidateHits, compileConstraints, deliver } from './delivery.mjs'
import { resolveEntityTarget } from './entity-target.mjs'
import { Postings } from './index-table.mjs'
import { requireValue } from '../runtime/contract.mjs'

import { businessData } from './current-view.mjs'

// A single record can describe distinct fields of one named object. Do not
// merge identical titles across records, competing values or opaque clauses.
function siblingFields(refs, byRef) {
  const fields = new Set()
  let identity
  for (const ref of refs) {
    const row = byRef.get(ref)
    if (row.kind !== 'minutes' || !/#D[1-9]\d*$/u.test(ref)) return false
    const data = businessData(row.text)
    if (!data.object || !data.fields.length) return false
    const key = JSON.stringify([ref.slice(0, ref.lastIndexOf('#')), row.source?.projectId, data.object, data.scope])
    if (identity && identity !== key) return false
    identity = key
    for (const { field } of data.fields) {
      if (fields.has(field)) return false
      fields.add(field)
    }
  }
  return fields.size > 1
}

const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const generic = new Set(['what', 'which', 'how', 'when', 'does', 'with', 'from', 'use', 'the', 'this',
  'is', 'was', 'it', 'its', 'of', 'to', 'in', 'on', 'at', 'as', 'by', 'an', 'or', 'do', 'me', 'your',
  'that', 'for', 'and', 'are', 'can', 'should', 'please', 'que', 'qué', 'です', 'ます', '什么', '哪个', '怎么'])
const identifiers = /[\p{L}\p{N}_]+(?:[-_.:/#][\p{L}\p{N}_]+)*/gu
const namespaceOf = id => id.match(/^[\p{L}][\p{L}\p{N}]*[-_:/#](?=[\p{L}\p{N}])/u)?.[0]
const cjk = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+)/u
const literalCode = word => /\d/u.test(word) && /\p{L}/u.test(word) && /[-_.:/#]/u.test(word)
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

// A phrase can qualify another name even when it is not the whole query.
// Keep the first searchable term as a lookup key. Do not scan the pool or
// split a Latin identifier into partial names to find these phrases.
function phraseStart(name) {
  if (!cjk.test(name) && /^[\p{L}\p{N}_]+(?:[-_.:/#][\p{L}\p{N}_]+)*$/u.test(name)) return
  const first = tokens(name).values().next().value
  if (first !== name) return first
}

function removeName(text, name) {
  if (!text.includes(name)) return text
  const start = /^[\p{Script=Latin}\d_]/u.test(name) ? '(?<![\\p{Script=Latin}\\d_-])' : ''
  const end = /[\p{Script=Latin}\d_]$/u.test(name) ? '(?![\\p{Script=Latin}\\d_-])' : ''
  if (!start && !end) return text.replaceAll(name, ' ')
  return text.replace(new RegExp(start + RegExp.escape(name) + end, 'gu'), ' ')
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

function residentTables(prior) {
  return {
    lexical: new Postings(prior?.lexical),
    aliases: new Postings(prior?.aliases),
    phrases: new Postings(prior?.phrases),
    entities: new Postings(prior?.entities),
    namespaces: new Postings(prior?.namespaces),
    incoming: new Postings(prior?.incoming),
    classes: new Postings(prior?.classes),
  }
}

function updateRow({ lexical, aliases, phrases, entities, namespaces, incoming, classes }, row, include) {
  const { ref } = row
  const { names, words } = lexicalFields(row)
  for (const name of names) {
    const hadName = aliases.has(name)
    aliases.update(name, ref, include)
    if (hadName !== aliases.has(name)) phrases.update(phraseStart(name), name, include)
  }
  for (const word of words) lexical.update(word, ref, include)
  for (const type of row.types ?? []) classes.update(type, ref, include)
  for (const id of row.entityIds ?? []) {
    const key = normalize(id)
    namespaces.update(namespaceOf(key), ref, include)
    entities.update(key, ref, include)
  }
  for (const link of row.relations ?? []) {
    if (link.type !== 'entity') incoming.update(link.ref, ref, include)
  }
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
  const phrases = new Map()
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
    for (const name of names) {
      if (useEntities && !aliases.has(name)) add(phrases, phraseStart(name), name)
      add(aliases, name, ref)
    }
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

  return bindIndex({ pool, byRef, hits, constraints }, mode,
    { lexical, aliases, phrases, entities, namespaces, incoming, classes })
}

function bindIndex({ pool, byRef, hits, constraints }, mode, tables) {
  const { lexical, aliases, phrases, entities, namespaces, incoming, classes } = tables
  const useEntities = Boolean(entities)

  function hasType(type, ref) {
    const members = classes.get(type)
    return Array.isArray(members) ? members.includes(ref) : members?.has(ref)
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

  function resolveCode(query, semantic, owners = entities) {
    return resolveEntityTarget({ query, semantic, entities: owners, namespaces, lexical, neighbors,
      byRef, tokens, normalize, namespaceOf, related })
  }

  function queryNames(text, words) {
    const names = new Set()
    if (aliases.has(text)) names.add(text)
    for (const word of words) {
      if (aliases.has(word)) names.add(word)
      for (const name of phrases.get(word) ?? []) if (text.includes(name)) names.add(name)
    }
    const projects = new Set()
    const projectNames = new Set()
    const subjects = new Map()
    // A short project name inside a longer one is not a second mention.
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const rest = removeName(text, name)
      if (text === rest) continue
      text = rest
      for (const ref of aliases.get(name)) {
        if (byRef.get(ref).kind === 'project') {
          projects.add(ref)
          projectNames.add(name)
        } else add(subjects, name, ref)
      }
    }
    return { projects, projectNames, subjects }
  }

  function namedEvidence(text, words, hard, semantic) {
    const { projects, projectNames, subjects } = queryNames(text, words)
    // The literal project reference remains mandatory in delivery. Use it
    // as a qualifier here, separate from the identity of the named object.
    const objects = []
    for (const ref of hard.named ?? []) {
      if (hits.has(ref) && byRef.get(ref).kind === 'project') {
        projects.add(ref)
        projectNames.add(normalize(ref))
      } else objects.push(ref)
    }
    if (!projects.size && !subjects.size) return
    // A directory is only a ranking hint. Scope a literal name by a project
    // actually mentioned in the request, including explicit handoff targets.
    function inScope(ref) {
      const ids = byRef.get(ref).projectIds
      return !projects.size || !ids?.length || ids.some(id => projects.has(id))
    }
    const conflict = considered => ({ reason: 'entity_conflict', considered, selected: [] })
    const ambiguous = considered => ({ reason: 'name_ambiguous', considered, selected: [] })
    const codes = [...words].filter(word => !projectNames.has(word) && (literalCode(word) || entities.has(word)))
    if (codes.length > 1 || objects.length > 1) return
    const [code] = codes
    const declared = entities.get(code)
    const [pinned] = objects
    if (pinned && hits.has(pinned) && declared && ![...declared].includes(pinned)) {
      return conflict([pinned, ...declared])
    }
    const owners = pinned && hits.has(pinned) ? [pinned] : declared && [...declared]
    if (owners?.length && !owners.some(ref => byRef.get(ref).kind === 'project')) {
      subjects.delete(code)
      if (pinned) subjects.delete(normalize(byRef.get(pinned).key ?? pinned))
      let qualified = owners.filter(inScope)
      if (!qualified.length) return conflict(owners)
      if (subjects.size) {
        const named = new Set([...subjects.values()].flat())
        qualified = qualified.filter(ref => named.has(ref) || neighbors(ref).some(id => named.has(id)))
        if (!qualified.length) return conflict([...owners, ...named])
      }
      if (!pinned && (projects.size || qualified.length !== owners.length)) {
        // Preserve the normal field and one-hop checks on the qualified
        // anchor. A project name is neither a field nor its supporting fact.
        for (const name of projectNames) text = removeName(text, name)
        return resolveCode(text, semantic, { get: key => key === code ? qualified : entities.get(key) })
      }
      return
    }
    if (pinned) return
    if (!hard.pins.length && aliases.get(text)?.length > 1 && !siblingFields(aliases.get(text), byRef)) return ambiguous([...aliases.get(text)])
    if (code && !declared) {
      const mentions = lexical.get(code)
      if (!mentions) return { reason: 'entity_not_found', selected: [], considered: [] }
      // A prose mention can rule out a mismatched name. It cannot create
      // a declared owner or a new relation.
      if (mentions.length === 1 && subjects.size && !subjects.has(code) && !related.test(text)) {
        const [ref] = mentions
        const named = [...subjects.values()].flat()
        if (!named.includes(ref)) return conflict([ref, ...named])
      }
    }
    if (!subjects.size && projects.size > 1 && !hard.pins.length) return ambiguous([...projects])
    if (!subjects.size || code && !subjects.has(code)) return
    const refs = subjects.get(code) ?? subjects.values().next().value
    let matching = refs.filter(inScope)
    if (subjects.size > 1) {
      // A key may be unique only within a project. Require the other
      // explicit name to describe the same candidate before narrowing it.
      if (!code || related.test(text)) return
      subjects.delete(code)
      const named = new Set([...subjects.values()].flat())
      matching = matching.filter(ref => named.has(ref))
      if (matching.length === 1) return { selected: matching, reason: 'name_qualified', considered: refs }
    }
    if (!matching.length) return conflict(refs)
    if (matching.length > 1) {
      if (!siblingFields(matching, byRef)) return ambiguous(matching)
      return
    }
    if (projects.size && !related.test(text)) return { selected: matching, reason: 'project_qualified', considered: refs }
  }

  function entityEvidence(query, semantic = [], hard = constraints(query), text = normalize(query), words = tokens(text)) {
    if (!useEntities) return
    const named = namedEvidence(text, words, hard, semantic)
    if (named || hard?.named?.length || hard?.pins?.length) return named
    return resolveCode(query, semantic)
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
    let ambiguous
    if (!semanticOnly) {
      const words = tokens(text)
      // A literal product/issue code has much higher specificity than
      // neighbouring words like "status". Never guess a different code.
      const codes = [...words].filter(literalCode)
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
        const entity = !entityIds.length && entityEvidence(query, [...semanticRefs], hard, text, words)
        if (entity?.reason === 'name_ambiguous') {
          ambiguous = new Set(entity.considered)
          for (const ref of ambiguous) boost(ref, 0)
        } else if (entity) {
          if (timing) {
            timing.associationMs = performance.now() - start
            start = performance.now()
          }
          const ranked = new Set(scores.keys())
          for (const ref of entity.considered) ranked.add(ref)
          if (timing) timing.rankMs = performance.now() - start
          return { selected: entity.selected, ranked: ranked.size,
            ...(entity.reason === 'entity_conflict' && { withheld: entity.reason }),
            target: entity.reason === 'entity_link' ? entity.selected[0] : undefined }
        }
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
        if (classes && hints.some(type => hasType(type, ref))) boost(ref, 0.5)
      }
    }
    const ordered = [...scores].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    const selected = []
    const threshold = (ordered[0]?.[1] ?? 0) * 0.45
    for (const [ref, score] of ordered) {
      if (ambiguous ? ambiguous.has(ref) : score >= threshold || semanticRefs.has(ref)) selected.push(ref)
    }
    if (timing) timing.rankMs = performance.now() - start
    return { selected, ranked: scores.size, ...(ambiguous && { ambiguity: 'name_ambiguous' }) }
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
      requireValue(!ranking.withheld, ranking.withheld)
      result = deliver(hits, hard, ranking.selected, budget, limit)
      // A truncated list of homonyms must never look like a unique answer.
      if (ranking.ambiguity && !ranking.selected.every(ref => result.refs.includes(ref))) {
        withheld = ranking.ambiguity
        result = deliver(hits, hard, [], budget, limit)
      }
      // A shorter anchor must not stand in for an omitted answer.
      if (ranking.target && !result.refs.includes(ranking.target)) {
        result = deliver(hits, hard, [], budget, limit)
      }
    } catch (error) {
      if (!['mandatory_over_budget', 'mandatory_exceeds_limit', 'unresolved_successor', 'entity_conflict'].includes(error.message)) throw error
      withheld = error.message
      result = { refs: [], context: [], bytes: 0, decisions: [] }
    }
    const references = result.refs.map(ref => describe(byRef.get(ref)))
    if (timing) timing.packMs = performance.now() - start
    return {
      ...result, ...(withheld && { withheld }), references, ...(timing && { timing }),
      ...(ranking.ambiguity && { ambiguity: ranking.ambiguity }),
      recallCounts: { registered: pool.length, eligible: hits.size, ranked: ranking.ranked,
        mandatory: hard.pins.length, delivered: result.refs.length },
      reasonCode: result.refs.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT',
    }
  }
  function fuse(query, projectId, chosen, hard) {
    const semantic = chosen.map(ref => ({ ref, revision: byRef.get(ref)?.revision }))
    const ranked = rank({ query, projectId, semantic }, hard)
    return ranked.ambiguity ? { ...ranked, selected: [] } : ranked
  }
  return { mode, search, fuse, entityEvidence, references: refs => refs.map(ref => describe(byRef.get(ref))) }
}

const indexes = new WeakMap()

// Rebind the search functions to this exact snapshot. Only the postings may
// be shared. Never retain the previous generation's hits, constraints or rows.
export function maintainRecallIndex(generation, previous, changed, retired) {
  const { workspaceId, pool, delta } = generation
  const prior = previous && indexes.get(previous.pool)
  requireValue(!prior || prior.workspaceId === workspaceId, 'scope_mismatch')
  const tables = residentTables(prior?.tables)
  delta.indexMode = prior?.tables ? 'incremental' : 'full'
  delta.unindexedRows = 0
  delta.indexedRows = 0
  if (prior?.tables) {
    for (const row of retired) {
      if (!previous.hits.has(row.ref)) continue
      updateRow(tables, row, false)
      delta.unindexedRows++
    }
  }
  for (const row of prior?.tables ? changed : pool) {
    requireValue(!row.source?.workspaceId || row.source.workspaceId === workspaceId, 'scope_mismatch')
    if (!generation.hits.has(row.ref)) continue
    updateRow(tables, row, true)
    delta.indexedRows++
  }
  const index = bindIndex(generation, 'hybrid', tables)
  indexes.set(pool, { index, tables, workspaceId })
}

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
  const { context, references, recallCounts, reasonCode, withheld, ambiguity } = recallIndex(generation).search({
    query: request.query, projectId, limit: request.limit, budget: header.perPromptBytes,
  })
  requireValue(generation.valid(), 'snapshot_changed')
  return { ...header, context, references, recallCounts, reasonCode, ...(withheld && { withheld }),
    ...(ambiguity && { ambiguity }) }
}

// A literal code shared by several decisions is a precision lookup. Preserve
// the native candidate set for the subsequent field read. The first ranked
// reference alone does not establish validity.
export function preferNativeDecisions(generation, request) {
  const words = [...tokens(normalize(request.query))].filter(literalCode)
  if (!words.length) return false
  const result = recallIndex(generation).search({ query: request.query, projectId: generation.projectId,
    limit: request.limit, budget: generation.header.perPromptBytes })
  if (result.withheld || result.ambiguity) return true
  return result.refs.length > 1 && result.refs.every(ref => {
    const row = generation.byRef.get(ref)
    if (row?.kind !== 'minutes') return false
    const terms = tokens(normalize(row.text))
    return words.some(code => terms.has(code))
  })
}
