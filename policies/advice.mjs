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

// The agenda title may be shared by many unrelated clauses. Require evidence
// from the decision itself before counting any words from that title.
const functionWords = new Set(('a an the and or but is are was were be been being do does did can could will would ' +
  'should may might must have has had to by for of at in on into over out from with as that these those this it its ' +
  'how what when where which who why if then than so me my we us our you your they them their he she his her about up ' +
  'every each before after until during next last today tomorrow yesterday morning afternoon evening noon midnight ' +
  'monday tuesday wednesday thursday friday saturday sunday daily weekly monthly annually scheduled required').split(' '))

// A single schedule can produce several overlapping bigrams. Break at dates,
// times and common instructions before extracting terms from any field. Keep
// the full statements for exact matches, additions and conflicting claims.
const dateAndTime = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}:\d{2}(?::\d{2})?(?: ?[ap]m)?\b/gu
// Require calendar context. An isolated number and unit may instead be an
// equipment identifier, a score or a duration.
const number = /[\d〇零一二三四五六七八九十]{1,4}/u.source
const calendar = `(?:${number}年)?(?:${number}|[每本上下])月(?:(?:第|最后)?${number}[日号天])?`
const day = /(?:每逢?|[本上下这])?(?:星期|礼拜|周)[一二三四五六日天末]|[每本上下](?:天|日|周|季度|年)|[今明昨前后][天日]/u.source
const period = /上午|下午|中午|晚上|早上|凌晨/u.source
const clock = `${number}(?:点钟?|时)(?:半|${number}分)?`
const hanSchedule = new RegExp(`(?:${calendar}|${day}|${period})(?:${clock})?(?:[之以][前后])?`, 'gu')
const hanInstruction = /(?:应当|必须|需要|务必|安排|计划|[应须需请定将要])[在于]|应当|必须|需要|务必|(?:按照?|依照)(?:统一)?(?:规定|要求|计划|时|期)|及时|进行|完成/gu

function decisionTerms(text) {
  const content = text.normalize('NFKC').toLowerCase()
    .replace(dateAndTime, ' ').replace(hanSchedule, ' ').replace(hanInstruction, ' ')
  // A one-digit equipment number would otherwise vanish at a script boundary.
  const terms = new Set(content.match(/(?<!\d)\d号(?=\p{Script=Han})/gu) ?? [])
  for (const part of content.split(/(\p{Script=Han}+)/u)) {
    if (/\p{Script=Han}/u.test(part)) {
      const chars = Array.from(part)
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i])
    } else {
      for (const token of part.match(/[\p{L}\p{N}_]{2,}/gu) ?? []) {
        if (!functionWords.has(token)) terms.add(token)
      }
    }
  }
  return terms
}

function supportsDraft(row, draft, terms) {
  if (relationTo(row, draft).relation !== 'coexist') return true
  const body = decisionTerms(row.text).intersection(terms)
  if (!body.size) return false
  const required = terms.size >= 8 ? 3 : Math.min(terms.size, 2)
  if (body.size >= required) return true
  const title = decisionTerms(row.title ?? '').intersection(terms)
  // A lone shared word can be incidental. Only let the agenda expand that
  // word when the decision and title both use it for this draft.
  if (body.size === 1 && body.isDisjointFrom(title)) return false
  return body.union(title).size >= required
}

function script(text) {
  const han = /\p{Script=Han}/u.test(text)
  const latin = /\p{Script=Latin}/u.test(text)
  return han === latin ? null : han ? 'han' : 'latin'
}

// Unlike the card worker, the minutes adapter makes one abstention decision
// for the entire draft. Its next two scores need not be relevant decisions.
export function minuteSuggestions(pool, query, ranked, prediction) {
  if (prediction.abstain || !ranked.length) return []
  const top = prediction.ranked.slice(0, ranked.length)
  requireValue(ranked.length <= 3 && ranked.every((ref, i) => ref === top[i]?.ref), 'invalid_advice')
  if (prediction.matched_refs !== undefined) {
    requireValue(Array.isArray(prediction.matched_refs), 'invalid_advice')
    const supported = new Set(prediction.matched_refs)
    return ranked.filter(ref => supported.has(ref))
  }
  const byRef = references.get(pool) ?? new Map(pool.map(row => [row.ref, row]))
  const draft = statements(query)
  const terms = decisionTerms(query)
  const supported = ranked.filter(ref => {
    const row = byRef.get(ref)
    requireValue(row?.kind === 'minutes' && row.status === 'valid', 'invalid_advice')
    return supportsDraft(row, draft, terms)
  })
  if (supported.length) return supported

  // A pure Han/Latin translation cannot share words. Preserve one distinct
  // semantic leader across scripts, never a tied or below-average alternative.
  const language = script(query)
  if (!language || !terms.size) return []
  const mean = top.reduce((sum, item) => sum + item.score, 0) / top.length
  const translations = top.filter(item => {
    const text = byRef.get(item.ref).text
    const target = script(text)
    return target && target !== language && decisionTerms(text).size
  })
  const [first, second] = translations
  if (!first || first.score === second?.score || top.length > 1 && first.score <= mean) return []
  return [first.ref]
}

// The model's abstention, per-item support check and top-three cutoff have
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
