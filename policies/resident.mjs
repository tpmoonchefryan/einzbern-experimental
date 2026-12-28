import { randomUUID } from 'node:crypto'
import { deliver } from '../engine/delivery.mjs'
import { recallIndex } from '../engine/global-recall.mjs'
import { projectedMode, requireValue } from '../runtime/contract.mjs'
import { selectedRefs } from './replay.mjs'
import { challengeFor, comparisonLinks, comparisonTitle, comparisonVerdict, currentComparison,
  fragmentOnly, leadingGroup, relatedNote, scopedFragmentChoice, semanticChoice, unsupportedTerm } from './semantic.mjs'
import { querySubject, retrievalSubject, subjectChoice } from './subject.mjs'
import { assist, retryTarget } from './focus.mjs'
import { forAdvice, draftSuggestions, minuteSuggestions } from './advice.mjs'
export { forAdvice }

// Only this function turns ranked references into text. A native fallback gets
// the original request, never a partially validated experimental response.
export async function decide(generation, runtime, req, start = performance.now(), execution) {
  const { slot, query, kind, at, limit } = req
  const { header, projectId, workspaceId, coverage } = generation
  requireValue(slot === 'R' || slot === 'W', 'invalid_slot')
  requireValue(generation.valid(), 'snapshot_changed')
  const read = slot === 'R'
  const hard = read ? generation.constraints(query) : { pins: [], links: new Map(), unresolved: [] }
  requireValue(!hard.unresolved.length, 'unresolved_successor')
  requireValue(!read || hard.pins.length <= limit, 'mandatory_exceeds_limit')
  const pool = read ? generation.eligible : forAdvice(generation, kind)
  const id = randomUUID()
  const scope = generation.indexScope ?? workspaceId + '/' + projectId
  const mode = projectedMode(slot, kind, runtime.readPolicy)
  const eligible = read && mode === 'fusion' && !hard.named.length && !hard.pins.length && query.length <= 384
  const index = read && recallIndex(generation)
  const grounding = read && index.entityEvidence(query, [], hard)
  // Preserve the native refusal even if a model independently ranks a pin.
  requireValue(!grounding || !['entity_conflict', 'name_ambiguous'].includes(grounding.reason),
    'native_disambiguation_required')
  const anchor = eligible && grounding
  const compare = eligible && !anchor && pool.length >= 3 && pool.length <= 12
  const groups = eligible && !anchor && limit >= 2 && pool.length > 12 && comparisonLinks(generation, hard)
  const job = compare ? { ...execution, subject: querySubject(query) ?? query }
    : groups ? { ...execution, compareGroups: true } : execution
  const prediction = await runtime.projected(slot, scope, pool, query, at, id, hard.pins, kind,
    ...(job ? [job] : []))
  const n = read ? Math.max(0, Math.min(limit, Math.max(3, hard.pins.length)) - hard.pins.length) : 3
  const focusRead = read && (mode === 'fusion' || mode === 'assisted')
  const ranked = n === 0 ? [] : selectedRefs(prediction, { selection: 'ranked', limit: n })
  // Only an accepted ranking may break a tie between grounded targets.
  // Keep the original ranking and abstention in the trace.
  const entity = anchor?.alternative && anchor.alternative === ranked[0] ? index.entityEvidence(query, ranked) : anchor
  const resolved = entity && (!prediction.abstain || prediction.reason_code === 'NO_TERM_SUPPORT')
  let { chosen, focus } = resolved
    ? { chosen: entity.selected.slice(0, n), focus: entity.reason }
    : focusRead
    ? assist(pool, query, ranked, ref => prediction.ranked.some(item => item.ref === ref))
    : { chosen: ranked }
  if (read && mode === 'fusion' && !focus && !prediction.abstain && limit >= 4 &&
      !hard.pins.length && !hard.named.length) {
    const note = relatedNote(pool, prediction.ranked, chosen, hard.links)
    if (note) {
      chosen = [...chosen, note]
      focus = 'linked_project_note'
    }
  }
  if (!read && kind === 'card') {
    const matched = new Set(prediction.matched_refs)
    chosen = ranked.filter(ref => matched.has(ref))
  } else if (!read) {
    chosen = minuteSuggestions(pool, query, ranked, prediction)
  }
  let retry
  let comparison
  const retryable = (mode === 'assisted' && prediction.reason_code === 'ABSTAIN') ||
    (mode === 'fusion' && prediction.reason_code === 'NO_TERM_SUPPORT')
  if (read && !resolved && retryable && n && !hard.named.length && prediction.abstain) {
    const match = retryTarget(pool, query)
    if (match && !generation.constraints(match.term).named.length) {
      requireValue(generation.valid(), 'snapshot_changed')
      const second = await runtime.projected('R', scope, pool, match.term, at, randomUUID(), hard.pins)
      const index = second.ranked.findIndex(hit => hit.ref === match.ref)
      retry = { rank: index < 0 ? null : index + 1, abstain: second.abstain, elapsed_ms: second.elapsed_ms }
      if (!second.abstain && index >= 0 && index < 3) {
        chosen = [match.ref]
        focus = 'confirmed_tool'
      }
    }
  }
  if (read && !resolved && mode === 'fusion' && !chosen.length && !hard.named.length && !hard.pins.length &&
      prediction.abstain && prediction.reason_code === 'NO_TERM_SUPPORT') {
    const evidence = prediction.cross_language
    let recovery = semanticChoice(evidence, pool, hard.links, n)
    const exhaustive = groups ? prediction.group_scores : compare ? evidence : undefined
    let current = !recovery && exhaustive ? currentComparison(exhaustive, generation, hard, n, groups || undefined) : undefined
    if (!recovery && !current && !retry && compare)
      current = scopedFragmentChoice(evidence, generation, hard, n)
    let refocused = false
    if (!fragmentOnly(evidence) && !recovery && !retry) {
      const ordinary = retrievalSubject(query, evidence, pool)
      const literal = !current && exhaustive && querySubject(query)
      const pair = literal && leadingGroup(exhaustive, generation, hard, n, groups || undefined)
      const subject = ordinary || (pair && literal)
      const check = subject && generation.constraints(subject)
      if (check && !check.named.length && !check.pins.length && !check.unresolved.length) {
        requireValue(generation.valid(), 'snapshot_changed')
        const job = { check:execution?.check }
        const next = await runtime.projected('R', scope, pool, subject, at, randomUUID(), [], undefined,
          compare ? { ...job, subject } : groups && pair ? { ...job, compareGroups:true } : job)
        if (next.abstain && next.reason_code === 'NO_TERM_SUPPORT') {
          if (ordinary) recovery = subjectChoice(evidence, next.cross_language, pool, hard.links, n)
          if (!recovery && pair && subject === literal) {
            const focused = currentComparison(groups ? next.group_scores : next.cross_language,
              generation, hard, n, pair.links)
            if (focused?.refs[0] === pair.decision && focused.refs[1] === pair.work) {
              current = { ...focused, refs:focused.refs.slice(0, 2) }
              refocused = true
            }
          }
        }
        retry = { abstain: next.abstain, elapsed_ms: next.elapsed_ms, mode: 'subject' }
      }
    }
    if (!recovery && current) {
      // Both items must fit before proposing the optional pair. The final
      // delivery below always runs the original mandatory-link checks.
      const packed = deliver(generation.hits, { pins: [], links: new Map() }, current.refs, header.perPromptBytes, limit)
      if (current.refs.slice(0, 2).every(ref => packed.refs.includes(ref))) recovery = current
    }
    const challenge = challengeFor(recovery, exhaustive, generation, hard, groups || undefined)
    if (challenge) {
      // A new group requires positive evidence. An existing high-score
      // result only loses eligibility on measured counterevidence.
      const subject = querySubject(query) ?? query
      const title = comparisonTitle(pool, challenge.work)
      const others = challenge.alternatives ?? []
      requireValue(generation.valid(), 'snapshot_changed')
      const proof = title && subject && subject.length <= 160 && query.includes(subject) &&
        others.length <= 20 && others.every(Boolean)
        ? await runtime.comparisonEvidence?.(subject, title, others, execution, challenge.minimumLead,
          { scope, pool }) : null
      const fragment = Number.isFinite(proof?.margin) && proof.margin <= -.01
      const verdict = challenge.required ? comparisonVerdict(recovery, title, proof, others)
        : { accepted:!fragment && !unsupportedTerm(proof),
            reason:fragment ? 'fragment_counterevidence' : unsupportedTerm(proof) ? 'term_alignment'
              : proof == null ? 'counterevidence_unavailable' : 'no_counterevidence' }
      // Keep only bounded scores and a gate outcome. No query, heading or
      // source body is retained in the comparison diagnostic.
      const measured = (value, bound) => Number.isFinite(value) && Math.abs(value) <= bound ? value : null
      comparison = { required:challenge.required, ...verdict, alternatives:others.length,
        score:measured(proof?.score, 1.000001), margin:measured(proof?.margin, 2.000002),
        alignment:measured(proof?.alignment, 2.000002),
        strongestAlternative:proof?.others?.length ? measured(Math.max(...proof.others), 1.000001) : null }
      if (!verdict.accepted) {
        recovery = undefined
        focus = challenge.required ? 'cross_language_unconfirmed'
          : fragment ? 'cross_language_fragment' : 'cross_language_alignment'
      }
    }
    if (recovery) {
      chosen = recovery.refs
      focus = refocused ? 'cross_language_group_subject'
        : recovery.scopedSubject ? 'cross_language_scoped_subject' : recovery.reason
    }
  }
  let response
  let result
  if (read) {
    // Keep explicit abstentions, cross-language checks and bounded assistance.
    // Fuse the ordinary semantic selections with the same native pool.
    let scored = resolved ? entity.considered.length : 0
    if (mode === 'fusion' && !focus && !prediction.abstain && chosen.length) {
      const fused = index.fuse(query, projectId, chosen, hard)
      scored = fused.ranked
      chosen = fused.selected.filter(ref => !hard.pins.includes(ref)).slice(0, n)
    }
    if (hard.named.length && !hard.pins.length) chosen = []
    const maxRefs = focusRead ? limit : Infinity
    let packed = deliver(generation.hits, hard, chosen, header.perPromptBytes, maxRefs)
    // A shorter supporting reference cannot answer in place of the target.
    if (resolved && entity.reason === 'entity_link' && !packed.refs.includes(entity.selected[0])) {
      packed = deliver(generation.hits, hard, [], header.perPromptBytes, maxRefs)
    }
    requireValue(packed.refs.length <= limit, 'mandatory_exceeds_limit')
    const { context, ...rest } = packed
    result = rest
    const recallCounts = { registered: generation.pool.length, eligible: pool.length,
      ranked: prediction.ranked.length, fused: scored, mandatory: hard.pins.length, delivered: packed.refs.length }
    response = { ...header, context, references: index.references(packed.refs), recallCounts,
      reasonCode: context.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT' }
  } else {
    result = draftSuggestions(pool, query, chosen)
    chosen = result.suggestions
    response = { ...result, headEventHash: header.headEventHash, governanceReview: header.governanceReview }
  }
  const model = { ...prediction, retry, ...(comparison && { comparison }), selected: chosen, mode, selection: focus ?? 'ranked', result,
    reason: prediction.reason_code, teacher_arm: 'unknown', probability: prediction.abstain_probability }
  requireValue(generation.valid(), 'snapshot_changed')
  const trace = {
    trace_id: id, slot, project: projectId, source: 'engine', snapshot: header.headEventHash,
    requested_mode: mode, applied_mode: mode, as_of: at, write_kind: read ? undefined : kind,
    budget: header.perPromptBytes, coverage, model, mandatory: hard.pins,
    links: [...hard.links], pool: read ? generation.pool : pool,
    elapsed_ms: performance.now() - start, compact: true, fallback: null,
  }
  return { result, response, trace }
}
