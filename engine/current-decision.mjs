// SPDX-License-Identifier: Apache-2.0
import { parseStrictInstant } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { requireValue } from '../runtime/contract.mjs'
import { businessData, decisionView, unverifiedRelation } from './current-view.mjs'
import { decisionReference } from './policy-action.mjs'

export { decisionView }

// A caller supplies an already verified projection, never a collection of
// ranked hits. A successor may have no lexical match with the original query.
function snapshot(gen, options) {
  const workspaceId = gen.header?.workspaceId ?? gen.workspaceId
  const headEventHash = gen.header?.headEventHash ?? gen.head ?? gen.headEventHash
  const version = gen.header?.version ?? gen.version ?? null
  const at = options.at ?? gen.at ?? new Date().toISOString()
  const asOf = options.asOf ?? null
  const instant = parseStrictInstant(asOf ?? at)
  const history = options.history ?? false
  requireValue(typeof history === 'boolean' && gen.byRef instanceof Map, 'invalid_request')
  requireValue(workspaceId && headEventHash && (!gen.valid || gen.valid()) &&
    [gen.workspaceId, options.workspaceId].every(id => id === undefined || id === workspaceId) &&
    [gen.head, gen.headEventHash, options.headEventHash].every(head => head === undefined || head === headEventHash) &&
    [gen.version, options.version].every(v => v === undefined || v === version), 'snapshot_changed')
  const readTime = parseStrictInstant(at)
  requireValue(instant <= readTime && (!gen.at || parseStrictInstant(gen.at) === readTime), 'snapshot_changed')
  return { byRef: gen.byRef, byAlias: gen.byAlias, uncertain: new Map(), instant,
    header: { workspaceId, headEventHash, version, at, asOf, history } }
}

function targetOf(input, options, { header }) {
  const target = typeof input === 'string' ? { ref: input } : input
  requireValue(target && typeof target === 'object' && !Array.isArray(target), 'invalid_request')
  const { ref, revision, object = options.object, field = options.field,
    scope = options.scope, projectId = options.projectId } = target
  for (const part of [ref, object, field, projectId, scope]) {
    requireValue(part === undefined || typeof part === 'string' && part.trim(), 'invalid_request')
  }
  requireValue(ref || object && field && revision === undefined, 'invalid_request')
  for (const key of ['headEventHash', 'workspaceId', 'version']) {
    requireValue(target[key] === undefined || target[key] === header[key], 'snapshot_changed')
  }
  return { ref, revision, object, field, scope, projectId }
}

function stateAt(row, { instant, header, byRef }) {
  const { recordedAt, validFrom, validUntil } = row.time ?? {}
  if (header.asOf && !recordedAt && !validFrom) return 'undated'
  if ((recordedAt && instant < parseStrictInstant(recordedAt)) ||
    (validFrom && instant < parseStrictInstant(validFrom))) return 'future'
  if (!['valid', 'obsolete', 'withdrawn'].includes(row.status)) return 'unknown_status'
  if (header.history) return 'historical'

  const next = new Set((row.relations ?? []).filter(edge => edge.type === 'supersededBy').map(edge => edge.ref))
  if (row.successor != null) next.add(row.successor)
  if (next.size > 1 || next.size && row.status !== 'obsolete') return 'conflict'
  if (next.size && !row.successor) return 'broken_successor'
  if (row.status === 'valid') {
    return validUntil && parseStrictInstant(validUntil) <= instant ? 'expired' : 'valid'
  }
  // Reconstruct the half-open interval only when the caller explicitly asks
  // for an earlier instant and the projection proves the end of validity.
  if (header.asOf && validUntil && instant < parseStrictInstant(validUntil)) return 'valid'
  if (header.asOf && !validUntil) return 'undated'
  if (row.successor) return byRef.get(row.successor)?.kind === 'minutes' ? 'superseded' : 'broken_successor'
  if (row.status === 'withdrawn' || row.relations?.some(edge => edge.type === 'declaredIn')) return 'withdrawn'
  return 'obsolete'
}

function failure(target, reason, path = []) {
  const status = ['withdrawn', 'conflict'].includes(reason) ? reason : 'unknown'
  return { status, reason, requestedRef: target.ref ?? null, ref: null, path, decision: null }
}

function applicable(row, target) {
  return !target.projectId || row.source?.projectId === target.projectId || row.projectIds?.includes(target.projectId)
}

// Only elide the addressed decision's own descriptor. Keep any predicate,
// competing value, further address or dissent in the notice for review.
function describesAffirmation(notice, decision) {
  if (affirmation(notice)) return true
  if (!decision.object) return false
  const object = RegExp.escape(decision.object.normalize('NFKC'))
  for (const { field } of decision.fields) {
    const name = RegExp.escape(field.normalize('NFKC'))
    const descriptor = new RegExp(String.raw`(?:关于\s*)?[\s「『“"(]*${object}[\s」』”"]*(?:的|['’]s)?[\s「『“"]*${name}[\s」』”")]*`, 'iu')
    if (!descriptor.test(notice)) continue
    const compact = notice.replace(descriptor, '').trim().replace(/\(\s*#\s*\)/u, '#')
      .replace(/^#\s*(?:中?的|中)?[\s,:]*/u, '#')
    if (affirmation(compact)) return true
  }
  return false
}

function affirmation(notice) {
  return /^(?:确认\s*)?#\s*(?:的?决定)?\s*(?:并)?(?:未|没有)(?:被)?撤[回销]\s*[,;]?\s*(?:仍然?(?:继续)?|继续)(?:沿用|有效|生效|执行|适用|保持有效)[。.]?$/u.test(notice) ||
    /^#\s+(?:(?:was|is|has been)\s+not|has not been)\s+(?:withdrawn|revoked)[, ]+(?:and\s+)?(?:remains valid|is still valid|continues in effect)\.?$/iu.test(notice)
}

// An opaque clause and a sibling's prose-only correction cannot safely be
// ordered. A veto is not a successor edge. Never infer the new value here.
function uncertainRecord(view, id) {
  if (view.uncertain.has(id)) return view.uncertain.get(id)
  const prefix = id + '#D'
  const candidates = view.byAlias?.get(id)
  let uncertain = false
  // Resident projections omit the alias index. They contain all decisions of
  // each live record in their native contiguous numbering, including history.
  for (let i = 0; !candidates || i < candidates.length; i++) {
    const ref = candidates ? candidates[i] : prefix + (i + 1)
    if (!ref.startsWith(prefix)) continue
    const row = view.byRef.get(ref)
    if (!row) break
    // A standalone notice with a single explicit address is checked by
    // objections() for that address. It cannot refer implicitly to siblings.
    if (!unverifiedRelation(row) || stateAt(row, view) !== 'valid') continue
    const notice = row.text.normalize('NFKC').trim().replace(/(?:minutes:)?[\w.-]+#D[1-9]\d*/iu, '#')
    if (affirmation(notice) || /^#\s*(?:(?:已|已经)?撤[回销]|(?:was |is )?(?:withdrawn|revoked))[。.]?$/iu.test(notice)) continue
    const address = row.text.match(/(?:minutes:)?[\w.-]+#D[1-9]\d*/iu)?.[0]
    if (address && /未|没有|not\b/iu.test(notice)) {
      // Resident snapshots have no alias index. Include only exact native
      // addresses and external keys from this project, never a title match.
      const same = view.byRef.values().filter(item => item.kind === 'minutes' &&
        item.source.projectId === row.source.projectId &&
        (item.ref === address || item.key + item.ref.slice(item.ref.lastIndexOf('#')) === address)).take(2).toArray()
      if (same.length === 1 && describesAffirmation(notice, businessData(same[0].text))) continue
    }
    uncertain = true
    break
  }
  view.uncertain.set(id, uncertain)
  return uncertain
}

// A textual objection can withhold a current answer. It never creates a
// native edge. Only inspect live clauses of this projection at this instant.
function addressedChallenge(row) {
  return /#D[1-9]/iu.test(row.text) && (unverifiedRelation(row) ||
    /提出异议|质疑|反对|不再有效|已失效|\b(?:dispute[ds]?|invalid|no longer valid)\b/iu.test(row.text))
}

function objections(view, row, decision) {
  if (view.header.history) return
  if (!view.objections) {
    view.objections = []
    for (const note of view.byRef.values()) {
      if (note.kind !== 'minutes' || !addressedChallenge(note) || stateAt(note, view) !== 'valid') continue
      view.objections.push(note)
    }
  }
  if (!view.objections.length) return
  const addresses = [row.ref, ...(decision.externalKey ? [decision.externalKey + '#D' + decision.number] : [])]
  const match = new RegExp('(?<![a-z0-9_./#-])(?:' + addresses.map(RegExp.escape).join('|') + ')(?![a-z0-9_#-])', 'iu')
  for (const note of view.objections) {
    if (note.ref === row.ref || note.source.projectId !== row.source.projectId || !match.test(note.text)) continue
    // A narrow, whole-notice affirmation is not an objection. Additional
    // clauses (including a subsequent reversal) still require review.
    const notice = note.text.normalize('NFKC').replace(match, '#').trim()
    if (describesAffirmation(notice, decision)) continue
    const scope = businessData(note.text).scope
    if (scope && scope !== decision.scope) continue
    if (note.time?.recordedAt && row.time?.recordedAt &&
      parseStrictInstant(note.time.recordedAt) < parseStrictInstant(row.time.recordedAt)) continue
    return note.ref
  }
}

function terminal(view, target, ref, path, row) {
  if (!applicable(row, target)) return failure(target, 'project_mismatch', path)
  const decision = decisionView(row, view.header)
  if (!view.header.history && (decision.unverifiedRelation ||
    !decision.object && !decision.relations.some(edge => edge.type === 'supersedes') &&
    uncertainRecord(view, decision.recordId))) return failure(target, 'unverified_relation', path)
  if (target.object && decision.object !== target.object) return failure(target, 'object_mismatch', path)
  if (target.scope && decision.scope !== target.scope) return failure(target, 'scope_mismatch', path)
  if (!target.field && !view.header.history && decision.structured) {
    if (!decision.fields.length) return failure(target, 'value_unknown', path)
    if (decision.fields.length > 1) return failure(target, 'field_required', path)
  }
  const selected = target.field ? decision.fields.find(item => item.field === target.field)
    : decision.fields.length === 1 ? decision.fields[0] : undefined
  if (target.field && !selected) return failure(target, 'field_unknown', path)
  if (selected?.valueState === 'unknown') return failure(target, 'value_unknown', path)
  const objection = objections(view, row, decision)
  if (objection) return { ...failure(target, 'conflict', path), reason: 'textual_objection',
    evidenceRefs: [ref, objection] }
  const status = view.header.history || view.header.asOf ? 'historical' : 'current'
  return { status, reason: view.header.history ? 'exact_history' : view.header.asOf ? 'as_of' : 'valid',
    requestedRef: target.ref ?? null, ref, path, decision, selected }
}

function follow(view, target) {
  const path = []
  const seen = new Set()
  let ref = target.ref
  let project
  while (true) {
    if (seen.has(ref)) return failure(target, 'successor_cycle', path)
    if (!decisionReference(ref)) return failure(target, path.length ? 'broken_successor' : 'invalid_ref', path)
    const row = view.byRef.get(ref)
    if (row?.kind !== 'minutes') return failure(target, path.length ? 'broken_successor' : 'missing_ref', path)
    requireValue(row.ref === ref && row.source?.workspaceId === view.header.workspaceId && row.source?.ref === ref &&
      (row.headEventHash === undefined || row.headEventHash === view.header.headEventHash), 'snapshot_changed')
    if (!path.length) {
      requireValue(target.revision === undefined || target.revision === row.revision, 'snapshot_changed')
      project = row.source.projectId
    } else if (row.source.projectId !== project) return failure(target, 'project_mismatch', path)
    path.push(ref)
    seen.add(ref)
    const state = stateAt(row, view)
    if (state === 'valid' || state === 'historical') return terminal(view, target, ref, path, row)
    if (state !== 'superseded') return failure(target, state, path)
    // A native replacement changes validity, but cannot make a different
    // object's or field's value an answer to the original question.
    if (path.length === 1) {
      const initial = businessData(row.text)
      target.object ??= initial.object
      target.scope ??= initial.scope
      if (initial.fields.length === 1) target.field ??= initial.fields[0].field
    }
    ref = row.successor
  }
}

// Group field lookups at one head. Only direct literal evidence is eligible.
// Do not index prose or let a retired clause shadow a later, independent one.
function byObject(view, targets) {
  const requested = new Map(targets.filter(t => !t.ref).map(t => [t.object, []]))
  if (!requested.size) return requested
  requested.prose = []
  requested.retiredProse = []
  for (const row of view.byRef.values()) {
    if (row.kind !== 'minutes') continue
    const data = businessData(row.text)
    const group = requested.get(data.object)
    if (group) group.push({ row, data })
    else if (!data.object && !/^\s*[{[]|(?:^|[;；\n])\s*(?:object|field|value|对象|字段|值)\s*[=:：]/u.test(row.text)) {
      requested.prose.push(row)
      if (row.relations?.some(edge => edge.type === 'declaredIn') && stateAt(row, view) === 'withdrawn') {
        requested.retiredProse.push(row)
      }
    }
  }
  return requested
}

function literal(value) {
  const part = value.normalize('NFKC')
  return new RegExp((/^[a-z0-9_]/iu.test(part) ? '(?<![a-z0-9_-])' : '') + RegExp.escape(part) +
    (/[a-z0-9_ ]$/iu.test(part) ? '(?![a-z0-9_-])' : ''), 'iu')
}

// Preserve the actual source span. Normalization is only for comparison.
// A name and field in different clauses cannot establish ownership. The
// narrow exception is a directly adjacent field assignment with an explicit
// possessive subject in the preceding clause and no competing subject.
const separator = /(?<!\d)[,，]|[,，](?!\d)|[;；、]|\b(?:and|but|while|whereas)\b|以及|并且|而且|同时|但是|[且而与和]/giu
const predicate = /(?:是|为|在|设于|位于|[:：=])|\b(?:is|are|uses?|has|have|requires?|serves?|located)\b/iu

function clauses(sentence, object, field) {
  const spans = []
  let start = 0
  for (const { index, 0: token } of sentence.matchAll(separator)) {
    const end = index + token.length
    const left = sentence.slice(start,index)
    const right = sentence.slice(end)
    const next = right.split(/[,，、]|\b(?:and|while|but|whereas)\b|以及|并且|而且|同时|但是/iu,1)[0].trim()
    // Compare normalized positions but return only original source slices.
    const offset = left.normalize('NFKC').length
    const window = sentence.slice(start).normalize('NFKC')
    const inside = pattern => {
      const hit = pattern.exec(window)
      return hit && hit.index <= offset && offset < hit.index + hit[0].length
    }
    if (inside(object) || inside(field)) continue
    if (!left.trim() && !/^(?:而|但是|并且|同时|but|while|whereas)$/iu.test(token)) continue
    if (!/[,，;；]|但是|而且|\b(?:but|whereas)\b/iu.test(token) && left.trim() &&
      !predicate.test(next) && !missing.test(next) &&
      !/^[a-z]+\s+\d+\b/iu.test(next)) continue
    if (left.trim()) spans.push(left)
    start = end
  }
  spans.push(sentence.slice(start))
  return spans
}

function mentionOnly(text, object, field) {
  if (!object.test(text) || !field.test(text)) return false
  const rest = text.replace(object,'').replace(field,'').trim()
  if (/撤回|撤销|异议|质疑|作废|失效|更正|不再|改为|冲突|\b(?:withdraw\w*|revok\w*|invalid|dispute\w*)\b/iu.test(rest)) return false
  if (/[?？]$/u.test(rest) && !/[,;。]/u.test(rest)) return true
  if (/^(?:的|['’]s)?\s*[。.]?$/iu.test(rest)) return true
  return /议题|议程|主题|话题|讨论|研讨|提问|请问|待查|\b(?:agenda|topic|discuss\w*|question)\b/iu.test(rest) &&
    !predicate.test(rest.replace(/(?:议题|议程|主题|话题|agenda|question|topic)\s*(?:[:：]|是|为|is\b)/iu,'')) && !missing.test(rest)
}

const missing = /无对应|缺少|缺失|空缺|未(?:设置|指定|登记|分配|提供|配置|确定|知|填|记录)|没有|不设|未设|暂无|尚无|无此|不详|不存在|(?:为|是|[:：])\s*无(?:$|[。；])|\b(?:no|none|not|without|missing|unknown|unset|unassigned|unavailable)\b/iu
const parallel = /分别|各自|\brespectively\b/iu

// Punctuation nominates a boundary, but does not establish that the
// following words are independent of the assignment. Require a subject
// and predicate or an adjacent attribute assignment before dropping them.
function independentTail(part, field) {
  const text = part.trim().normalize('NFKC').replace(/^(?:但(?:是)?|而|but\b|while\b)\s*/iu, '')
  if (!text) return true
  if (/^[\p{L}\p{N}_-]{1,24}的[\p{L}\p{N}_-]{1,20}(?:是|为|在|位于|设在|没有|未设|缺失|暂无|[:=])/u.test(text)) return true
  if (/^(?:自|从|至|到|仅|限|只|现|今|原|已|在|改|变|调整|后|不|待|将|有效|该|此|其|本|暂|于|若|如|按|当|届|截止|转|并|仍)|^(?:it|this|that|now|only|from|as|until|after|before|effective|valid|then|no|will|was|is|has|expires?)\b/iu.test(text)) return false
  const assignment = /^([\p{L}\p{N}_-]{1,32}?)\s*(?:位于|设在|是|为|在|[:=])\s*\S/u.exec(text)
  if (assignment) {
    const subject = assignment[1]
    return !/(?:改|变更|调整|换|转|开始|更新|止|定|起|后|前|时|日|月|年|期限|日期|时间)$/u.test(subject) &&
      (!field.test(subject) || subject.includes('的'))
  }
  return /^(?:[\w'-]+\s+){1,6}(?:uses?|is|are|has|have|requires?|serves?)\s+\S|^[a-z]+\s+\d+\b/iu.test(text)
}

function qualified(text) {
  return /不再|停止|失效|停用|作废|过期|改为|变更|有效(?:期|至)|仅限|截至|暂缓|取消|\b(?:until|unless|expired|discontinued|effective|no longer)\b/iu.test(text)
}

function fragment(row, object, field) {
  const spans = []
  let conditional = false
  let paired = false
  let mention = false
  let uncertain = false
  for (const sentence of row.text.split(/(?<=[。！？!?\n])|(?<=\.)\s+/u)) {
    const normalized = sentence.normalize('NFKC')
    if (!object.test(normalized) || !field.test(normalized)) continue
    paired = true
    if (parallel.test(normalized)) return { uncertain: true }
    if (mentionOnly(normalized, object, field)) {
      mention = true
      continue
    }
    const pieces = clauses(sentence, object, field)
    let matched = false
    let topic = false
    for (let i = 0; i < pieces.length; i++) {
      const part = pieces[i].trim()
      const text = part.normalize('NFKC')
      const key = field.exec(text)
      if (!key) continue
      if (mentionOnly(text, object, field)) {
        topic = true
        mention = true
        continue
      }
      const owner = object.exec(text)
      if (!owner) {
        const prev = pieces[i-1]?.normalize('NFKC') ?? ''
        const subject = object.exec(prev)
        if (!subject || key.index !== 0 ||
          !/^(?:的|['’]s\b)/iu.test(prev.slice(subject.index + subject[0].length)) ||
          !/^\s*(?:[:=]|是|为|在|位于|is\b)/iu.test(text.slice(key[0].length))) continue
      }
      matched = true
      if (pieces[i+1] && !independentTail(pieces[i+1], field) ||
        qualified(text.replace(object,'').replace(field,''))) {
        conditional = true
        uncertain = true
        continue
      }
      if (missing.test(text) || /[?？]/u.test(text) || /无\s*$/u.test(text.slice(0,key.index)) ||
        /^(?:编号|代码|名称|备注|说明|历史|别名)/u.test(text.slice(key.index + key[0].length)) ||
        /(?:备用|备选|历史|旧|前任|原有|上次|曾用)$/u.test(text.slice(0,key.index)) ||
        /\b(?:previous|old|backup|former|alternate)\s+$/iu.test(text.slice(0,key.index))) {
        uncertain = true
        continue
      }
      spans.push(part)
    }
    if (!matched && (!topic || pieces.some(part => !object.test(part) &&
      /改为|撤回|异议|作废|更正|质疑|不再|调整为|确定为/u.test(part)))) uncertain = true
  }
  if (spans.length > 1) return { conflict: true }
  if (!paired && !uncertain) {
    const full = row.text.normalize('NFKC')
    uncertain = object.test(full) && field.test(full)
  }
  return { text: spans[0], uncertain, mention, conditional }
}

function lookup(view, target, objects) {
  if (target.ref) return follow(view, target)
  if (view.header.history) return failure(target, 'history_requires_ref')
  // declaredIn points from the retired clause to a record, not a
  // replacement clause. Invert only for this subject, field and instant.
  const declarations = new Set()
  function rememberWithdrawal(row) {
    for (const edge of row.relations ?? []) {
      if (edge.type === 'declaredIn') declarations.add(edge.ref)
    }
  }
  let active
  let reason = 'not_found'
  for (const { row, data } of objects.get(target.object)) {
    if (!data.fields.some(item => item.field === target.field)) continue
    if (!applicable(row, target) || target.scope && target.scope !== data.scope) {
      if (reason === 'not_found') reason = 'not_applicable'
      continue
    }
    const state = stateAt(row, view)
    if (state === 'future' || state === 'expired' || state === 'superseded') continue
    if (state === 'withdrawn' || state === 'obsolete') {
      if (state === 'withdrawn') rememberWithdrawal(row)
      if (state === 'withdrawn' || reason === 'not_found') reason = state
      continue
    }
    if (state !== 'valid') return failure(target, state)
    if (active) return failure(target, 'conflict')
    active = row
  }
  const object = literal(target.object)
  const field = literal(target.field)
  // A prose source may itself be withdrawn. Discover it before accepting
  // live candidates so the traversal order cannot revive its notice.
  for (const row of objects.retiredProse) {
    if (target.scope || !applicable(row, target)) continue
    const hit = fragment(row, object, field)
    if (hit.text || hit.conditional || hit.conflict) rememberWithdrawal(row)
  }
  let evidence
  let conditional
  let uncertain = false
  for (const row of objects.prose) {
    if (declarations.size && declarations.has(decisionReference(row.ref)?.id) &&
      !row.relations?.some(edge => edge.type === 'supersedes')) continue
    // Addressed amendments are checked against the exact source in terminal.
    // They are not competing assignments in a different project.
    if (addressedChallenge(row)) continue
    const hit = fragment(row, object, field)
    if (!hit.text && !hit.uncertain && !hit.conflict) {
      if (hit.mention && !target.scope && applicable(row, target) && stateAt(row, view) === 'valid' &&
        reason === 'not_found') reason = 'value_unknown'
      continue
    }
    if (target.scope || !applicable(row, target)) {
      if (reason === 'not_found') reason = target.scope ? 'not_applicable' : 'project_mismatch'
      continue
    }
    const state = stateAt(row, view)
    if (state === 'future' || state === 'expired' || state === 'superseded') continue
    if (state === 'withdrawn' || state === 'obsolete') {
      if (state === 'withdrawn' || reason === 'not_found') reason = state
      continue
    }
    if (state !== 'valid') return failure(target, state)
    if (hit.conflict || (hit.text || hit.conditional) && active) {
      return { ...failure(target, 'conflict'), evidenceRefs: active ? [active.ref, row.ref] : [row.ref] }
    }
    if (hit.uncertain) {
      if (hit.conditional) conditional = row
      uncertain = true
      continue
    }
    if (conditional) return { ...failure(target, 'conflict'), evidenceRefs: [conditional.ref, row.ref] }
    active = row
    evidence = hit.text
  }
  // A free-text notice does not replace an authoritative withdrawal.
  if (reason === 'withdrawn' && (!active || evidence && unverifiedRelation(active))) {
    return failure(target, reason)
  }
  if (uncertain) return failure(target, 'uncertain_attribution')
  if (!active) return failure(target, reason)
  if (!evidence) return terminal(view, target, active.ref, [active.ref], active)
  const result = terminal(view, { ref: active.ref, projectId: target.projectId }, active.ref, [active.ref], active)
  if (!result.decision) return result
  return { ...result, status: 'evidence', reason: 'unstructured_source',
    selected: { text: evidence, sourceStatus: result.status, format: 'prose' } }
}

/** Internal resolution result. Only deliverDecisions projects it for the host. */
export function resolveDecision(gen, input, options = {}) {
  const view = snapshot(gen, options)
  const target = targetOf(input, options, view)
  const result = lookup(view, target, byObject(view, [target]))
  requireValue(!gen.valid || gen.valid(), 'snapshot_changed')
  return result
}

function payload(result) {
  const { decision, selected, ref, status } = result
  return {
    status, ref, revision: decision.revision, projectId: decision.source.projectId ?? null,
    ...(decision.object && { object: decision.object }),
    ...(decision.scope && { scope: decision.scope }),
    ...(decision.conditions.length && { conditions: decision.conditions }),
    ...(selected ?? { text: decision.text, valueState: decision.valueState }),
  }
}

/** Budget the exact UTF-8 context, including escaped text and line separators. */
export function deliverDecisions(gen, inputs, options = {}) {
  const requested = options.budget ?? gen.header?.perPromptBytes ?? 1600
  requireValue(Array.isArray(inputs) && inputs.length && Number.isSafeInteger(requested) && requested >= 0,
    'invalid_request')
  const budget = Math.min(requested, gen.header?.perPromptBytes ?? requested)
  requireValue(Number.isSafeInteger(budget) && budget >= 0, 'invalid_request')
  const view = snapshot(gen, options)
  const targets = inputs.map(input => targetOf(input, options, view))
  const objects = byObject(view, targets)
  const refs = []
  const context = []
  const delivered = new Set()
  let bytes = 0
  const results = targets.map(target => {
    const result = lookup(view, target, objects)
    const { requestedRef, reason, status } = result
    if (!result.decision) return { requestedRef, status, reason,
      ...(result.evidenceRefs && { evidenceRefs: result.evidenceRefs }) }
    const record = payload(result)
    const line = JSON.stringify(record)
    if (delivered.has(line)) return { requestedRef, reason, ...record }
    const cost = Buffer.byteLength(line) + (context.length ? 1 : 0)
    if (bytes + cost > budget) return { requestedRef, status: 'withheld', reason: 'over_budget' }
    context.push(line)
    delivered.add(line)
    refs.push(result.ref)
    bytes += cost
    return { requestedRef, reason, ...record }
  })
  requireValue(!gen.valid || gen.valid(), 'snapshot_changed')
  return { schemaVersion: 'einzbern.current-decision.v1', ...view.header, results, refs, context, bytes }
}
