// SPDX-License-Identifier: Apache-2.0
// Only use an English/Han recheck after ordinary lexical evidence was insufficient.
// Numeric scores never establish authority, eligibility, or a link between records.
function repeatsWork(card, work) {
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const title = normalize(work.title ?? '')
  return !title || normalize(card.title).includes(title)
}

function localCard(pool, work) {
  if (!work.key || work.key.length < 6) return
  const related = pool.filter(c => c.status === 'valid' && c.kind === 'card' &&
    c.scope === 'project' && c.title?.split(/[^A-Za-z0-9_:-]+/u).includes(work.key))
  // A card with its own decision relation is not an independent vote for
  // the work's decision. Do not silently drop that relation to rescue a pair.
  if (related.some(c => c.decidedIn?.length)) return
  if (related.length === 1 && !repeatsWork(related[0], work)) return related[0]
}

function tagged(card, work) {
  return card.title?.endsWith(' [' + work.key + ']') && card.title.indexOf('[') === card.title.lastIndexOf('[')
}

// A repeated procedural heading is not an independent subject match.
// Only remove a literal wrapper shared with another eligible title. Use
// the remaining span solely to challenge a proposed optional group.
export function comparisonTitle(pool, workRef) {
  const works = pool.filter(row => row.kind === 'work' && row.status === 'valid' && row.scope !== 'user')
  const work = works.find(row => row.ref === workRef)
  if (!work?.title || work.title.length > 160 || /[\r\n]/u.test(work.title) ||
      !(work.text === work.title || work.text?.startsWith(work.title + '\n'))) return
  const title = work.title.trim()
  const prefix = /^(?:procedures?|instructions?|guidelines?|workflow|process) (?:for|on) /iu.exec(title)?.[0]
  if (prefix && works.some(r => r !== work && r.title?.startsWith(prefix))) return title.slice(prefix.length)
  const suffix = /的(?:操作|工作)(?:流程|安排|步骤|指南)$/u.exec(title)?.[0]
  if (suffix && works.some(r => r !== work && r.title?.endsWith(suffix))) return title.slice(0, -suffix.length)
  return title
}

// Preserve the complete ordinary top three. An optional fourth item must
// already be next in rank, explicitly tagged, and attached to the same
// winning work/decision pair. It cannot introduce another required link.
export function relatedNote(pool, ranked, selected, links) {
  if (pool.length > 12 || selected.length !== 3 || ranked.length !== pool.length ||
      selected.some((ref, i) => ref !== ranked[i].ref)) return
  const [a, b, third, fourth] = ranked.slice(0, 4).map(hit => pool.find(x => x.ref === hit.ref))
  if (!a || !b || third?.kind !== 'minutes' || fourth?.kind !== 'card') return
  const [work, decision] = a.kind === 'work' ? [a, b] : [b, a]
  if (work.kind !== 'work' || decision.kind !== 'minutes' ||
      [work, decision, third, fourth].some(r => r.status !== 'valid')) return
  const next = links.get(work.ref)
  if (next?.length !== 1 || next[0] !== decision.ref || links.has(fourth.ref) ||
      pool.filter(x => x.kind === 'work' && x.key === work.key).length !== 1) return
  if (localCard(pool, work) !== fourth || !tagged(fourth, work)) return
  return fourth.ref
}

function contrast(item, multiple, gap = 0) {
  return Number.isFinite(item.background_rms) && item.background_rms >= 0.05 &&
    Number.isFinite(item.background_peak) && item.score >= multiple * item.background_rms &&
    item.score - item.background_peak >= gap
}

function supportedSubject(item) {
  return (item.score >= .32 && contrast(item, 3.5, .12) && (item.lead >= .015 || item.score >= .42)) ||
    (item.score >= .28 && contrast(item, 4.5, .15))
}

// A large lead over an unrelated record is not evidence that the requested
// item exists. Require comparable titles with a distinguishing term on each
// side before treating a score gap as a choice between similar operations.
function rivals(left, right) {
  function parts(title) {
    if (!title || title.length > 384) return new Set()
    const text = title.normalize('NFKC').toLowerCase()
    const terms = new Set(text.match(/[a-z]{4,}/gu))
    for (const run of text.match(/[\u3400-\u9fff]{2,}/gu) ?? [])
      for (let i = 1; i < run.length; i++) terms.add(run.slice(i - 1, i + 1))
    return terms
  }
  const a = parts(left), b = parts(right)
  let common = 0
  for (const term of a) if (b.has(term)) common++
  return common >= 2 && common * 2 > Math.max(a.size, b.size) && common < Math.min(a.size, b.size)
}

// Several work items may describe related operations. A nearby work title
// can outrank the matching decision. Compare like roles, using only explicit,
// non-overlapping links from the engine. An extra, unaccounted card or a
// competing free-standing decision makes this form of recovery ineligible.
function linkedComparison(evidence, pool, hits, links, slots, headings = false) {
  if (slots < 2 || evidence.length !== pool.length || pool.length > 64 ||
      !(headings ? contrast(evidence[0], 3, .08) : contrast(evidence[0], 3.5, .12)) ||
      evidence[0].score < .28) return
  const work = pool.filter(r => r.kind === 'work')
  if (work.length < 2 || new Set(work.map(w => w.key)).size !== work.length) return
  const used = new Set(), groups = []
  for (const row of work) {
    const refs = links.get(row.ref)
    if (refs?.length !== 1) return
    const current = pool.find(r => r.ref === refs[0] && r.kind === 'minutes')
    const card = localCard(pool, row)
    if (!current || !card || used.has(current.ref) || used.has(card.ref)) return
    used.add(row.ref)
    used.add(current.ref)
    used.add(card.ref)
    groups.push([row, current, card].map(r => hits.get(r.ref)))
  }
  const best = groups.find(pair => pair[0] === evidence[0] || pair[1] === evidence[0])
  if (!best) return
  const [task, decision, note] = best
  if (task.score < .24 || decision.score < .20 || note.score < .10) return
  const title = work.find(r => r.ref === task.ref).title
  if (!groups.some(([candidate, clause], i) => candidate !== task &&
      (contrast(candidate, 2) || contrast(clause, 2)) && rivals(title, work[i].title))) return
  if (pool.some(r => !used.has(r.ref) && (r.kind !== 'minutes' ||
      hits.get(r.ref).score >= Math.min(task.score, decision.score)))) return
  for (const other of groups) {
    if (best === other) continue
    if (best.some((item, i) => headings && i > 0
      ? item.score <= other[i].score : item.score - other[i].score < .025)) return
  }
  const refs = [decision.ref, task.ref]
  // If a supporting role is close to its runner-up, do not offer the
  // card. The pair still needs an independent title comparison below.
  if (headings) {
    const subject = comparisonTitle(pool, task.ref)
    const alternatives = work.filter(w => w.ref !== task.ref).map(w => comparisonTitle(pool, w.ref))
    if (!subject || alternatives.some(t => !t) || !alternatives.some(t => rivals(subject, t))) return
    return { refs, reason:'cross_language_headings', alternatives }
  }
  if (slots > 2 && note.score >= .15) refs.push(note.ref)
  return { refs, reason: 'cross_language_comparison' }
}

// A work item and its decision may use identical language. Count them as one
// signal. Only a unique, explicitly related project card can support a weaker pair.
function linkedChoice(evidence, pool, hits, links, slots) {
  const [first, second, third] = evidence
  if (!second || slots < 2 || first.score < 0.20) return
  const pair = pool.filter(c => c.status === 'valid' && (c.ref === first.ref || c.ref === second.ref))
  const work = pair.find(c => c.kind === 'work')
  if (!work) return
  const next = links.get(work.ref)
  if (!next?.length) return
  const decision = pair.find(c => c.kind === 'minutes' && next.includes(c.ref))
  if (!decision) return
  const card = localCard(pool, work)
  const cardSignal = card && hits.get(card.ref)
  const soleWork = !pool.some(c => c.kind === 'work' && c.status === 'valid' && c !== work)
  const strong = first.score >= 0.47 ||
    (first.score >= 0.35 && first.pair_floor >= 0.84 && first.pair_gap >= 0.025)
  // A summary may match the general topic yet miss the qualifier in its
  // title. Confirm that the measured heading is the entire work title.
  // Only an explicit local link to a unique current decision can use it.
  const task = hits.get(work.ref)
  const heading = soleWork && next.length === 1 && cardSignal && !first.subject && third &&
    evidence.length === pool.length && pool.every(c => c.scope !== 'user') &&
    pool.filter(c => c.kind === 'card').length === 1 && work.title && !work.title.includes('\n') &&
    work.text?.startsWith(work.title + '\n') && task.heading
  if (heading && !strong && task.score < .40 && hits.get(decision.ref).score < .30 &&
      (heading.score < .28 || heading.phrase_margin < -.08)) return
  // A shared subject is a consistency check, never another vote. In
  // particular a general-purpose card cannot rescue a weak topic match.
  if (!strong && first.subject && !supportedSubject(first.subject)) return
  if (first.score >= 0.28 && second.score >= 0.24 && first.score - (third?.score ?? 0) >= 0.05) {
    const corroborated = soleWork && cardSignal?.score >= 0.15 &&
      (contrast(first, 3.25) || contrast(second, 3.25) || (contrast(first, 3) && contrast(second, 3)))
    if (corroborated || strong) {
      const refs = [decision.ref, work.ref]
      if (slots > 2 && cardSignal?.score >= 0.15) refs.push(card.ref)
      return { refs, reason: 'cross_language_linked' }
    }
  }

  // Require the complete visible pool. A small shortlist taken from a larger
  // project cannot establish that a weaker work match is uncontested.
  // Keep the ordinary floor for both leaders. Only an exact, unambiguous
  // project tag may include a less similar note in the remaining slot.
  if (heading && heading.score >= .40 && heading.phrase_margin >= .05 &&
      second.score >= .24 && first.score - third.score >= .05 && contrast(first, 2.5) &&
      cardSignal.score >= .05 && tagged(card, work) && !links.has(card.ref)) {
    const refs = [decision.ref, work.ref]
    if (slots > 2) refs.push(card.ref)
    return { refs, reason: 'cross_language_heading' }
  }
  if (!soleWork || next.length !== 1 || !cardSignal || !third ||
      cardSignal.score < 0.10 || evidence.length !== pool.length || pool.some(c => c.scope === 'user')) return
  // Two tightly agreeing leaders can be well separated from every other
  // result even when the linked card is a weak absolute match. Require
  // independent contrast against the background for all three records.
  if (first.score >= .28 && second.score >= .24 && second.score - third.score >= .10 &&
      contrast(first, 3.5, .10) && contrast(second, 3.5, .10) &&
      Number.isFinite(cardSignal.background_rms) && cardSignal.score >= 2 * cardSignal.background_rms &&
      pool.filter(r => r.kind === 'card').length === 1) {
    const refs = [decision.ref, work.ref]
    if (slots > 2) refs.push(card.ref)
    return { refs, reason: 'cross_language_pair' }
  }
  if (first.subject?.score >= .34 && first.subject.lead >= .015 && contrast(first.subject, 3.5, .14) &&
      first.score >= .24 && second.score >= .16 && second.score > third.score && first.score - third.score >= .07) {
    const refs = [decision.ref, work.ref]
    if (slots > 2 && cardSignal.score >= .15) refs.push(card.ref)
    return { refs, reason: 'cross_language_subject' }
  }
  if (work.ref !== first.ref) return
  if (first.score <= second.score || first.score - third.score < 0.10 || second.score <= third.score) return
  if (!contrast(first, 3.25, 0.08) && !(contrast(first, 2.5, 0.05) && contrast(second, 2.5, 0.05))) return
  const refs = [decision.ref, work.ref]
  if (slots > 2) refs.push(card.ref)
  return { refs, reason: 'cross_language_corroborated' }
}

// A fragment that scores as highly as the whole phrase provides no
// evidence for the qualifier. This veto cannot authorize a new result.
export function fragmentOnly(evidence) {
  const margin = evidence?.[0]?.subject?.phrase_margin
  return margin !== undefined && margin < .01
}

export function semanticChoice(evidence, pool, links, slots) {
  if (!evidence?.length || slots <= 0 || fragmentOnly(evidence)) return
  const [first, second] = evidence
  const hits = new Map(evidence.map(item => [item.ref, item]))
  const viable = pool.filter(c => c.status === 'valid' && hits.has(c.ref))
  if (hits.size !== evidence.length || viable.length !== hits.size) return
  const linked = linkedChoice(evidence, pool, hits, links, slots)
  if (linked) return linked
  const compared = linkedComparison(evidence, pool, hits, links, slots)
  if (compared) return compared
  const agreement = first.score >= 0.35 && first.dense >= 0.84 && first.gap >= 0.025
  if ((first.score >= 0.47 || agreement) && first.score - (second?.score ?? 0) >= 0.07) {
    return { refs: [first.ref], reason: 'cross_language' }
  }
}

// Only a phrase shared by two different work records can be scoped out.
// The strong original leader must also win the ordinary group comparison.
// Preserve its reason: close supporting roles require stricter title proof.
export function scopedFragmentChoice(evidence, generation, hard, slots) {
  const { eligible } = generation
  if (slots < 2 || !fragmentOnly(evidence) || evidence.length !== eligible.length ||
      eligible.length > 12 || !Number.isFinite(evidence[0].subject.phrase_margin)) return
  const [first, second] = evidence
  const links = comparisonLinks(generation, hard, { scopedFragment:true })
  const current = links?.get(first.ref)
  if (current?.length !== 1 || !second || first.ref === second.ref || !links.has(second.ref)) return

  const { phrase_margin, ...subject } = first.subject
  const local = [{ ...first, subject }, ...evidence.slice(1)]
  const strong = semanticChoice(local, eligible, new Map(), 1)
  if (strong?.reason !== 'cross_language' || strong.refs[0] !== first.ref) return
  const pair = currentComparison(local, generation, hard, 2, links)
  if (pair?.refs.length !== 2 || pair.refs[0] !== current[0] || pair.refs[1] !== first.ref) return
  return { ...pair, scopedSubject:true }
}

// Establish eligibility before requesting more than the initial 12 scores.
// Only the engine can identify the target clause. No relationship or
// authority is inferred from an embedding, and no new pin is created.
export function comparisonLinks(generation, hard, { scopedFragment = false } = {}) {
  const { pool, eligible } = generation
  if (eligible.length > 64 || hard.pins.length || hard.named.length || hard.unresolved.length ||
      eligible.some(item => item.scope === 'user' || item.status !== 'valid')) return
  const work = eligible.filter(r => r.kind === 'work')
  const linked = hard.links.size > 0
  if (work.length < 2 || eligible.filter(r => r.kind === 'card').length !== work.length ||
      (linked && hard.links.size !== work.length)) return
  const groups = new Map(), used = new Set()
  for (const item of work) {
    const card = localCard(eligible, item)
    if (!card || !tagged(card, item) || card.decidedIn?.length || used.has(card.ref) ||
        item.decidedIn?.length !== 1) return
    // Every group contributes to the fragment comparison, including the rivals.
    if (scopedFragment && card.linkedWorkIds !== undefined) {
      const ids = card.linkedWorkIds
      if (!Array.isArray(ids) || ids.length > 1 || (ids.length === 1 && ids[0] !== item.ref)) return
    }
    const target = item.decidedIn[0]
    if (typeof target !== 'string' || !target.startsWith('minutes:')) return
    // A reference to an entire minute must resolve to one clause, including
    // excluded records. A direct link is optional even if the clause is live.
    const clauses = pool.filter(r => r.kind === 'minutes' &&
      (r.ref === target || r.ref.split('#')[0] === target))
    if (clauses.length !== 1 || clauses[0].status !== (linked ? 'obsolete' : 'valid')) return
    const refs = linked ? hard.links.get(item.ref) : [clauses[0].ref]
    if (refs?.length !== 1 || used.has(refs[0]) ||
        !eligible.some(row => row.ref === refs[0] && row.kind === 'minutes')) return
    used.add(card.ref)
    used.add(refs[0])
    groups.set(item.ref, refs)
  }
  return groups
}

export function currentComparison(evidence, generation, hard, slots, groups) {
  const { eligible } = generation
  if (!evidence?.length || slots < 2 || evidence.length !== eligible.length || fragmentOnly(evidence)) return
  const links = groups ?? comparisonLinks(generation, hard)
  if (!links) return
  const hits = new Map(evidence.map(r => [r.ref, r]))
  if (hits.size !== eligible.length || !eligible.every(r => hits.has(r.ref))) return
  const choice = linkedComparison(evidence, eligible, hits, links, slots)
  if (choice) return { refs: choice.refs,
    reason: hard.links.size ? 'cross_language_comparison' : 'cross_language_current' }
  // Strictly tied roles are ineligible. A close result on a decision or
  // note can only be corroborated by the complete set of visible headings.
  return linkedComparison(evidence, eligible, hits, links, slots, true)
}

// A request like "look up our decision about …" may dilute a heading score.
// Before removing that clause, identify a unique pair in the original request.
// Neither a stronger focused score nor a note can override a competing leader.
export function leadingGroup(evidence, generation, hard, slots, groups) {
  const first = evidence?.[0]
  if (slots < 2 || !first || fragmentOnly(evidence) || first.score < .22 ||
      !contrast(first, 2.5, .05) || evidence.length !== generation.eligible.length) return
  const links = groups ?? comparisonLinks(generation, hard)
  if (!links) return
  const hits = new Map(evidence.map(row => [row.ref, row.score]))
  if (hits.size !== generation.eligible.length || !generation.eligible.every(x => hits.has(x.ref))) return
  for (const [work, [decision]] of links) {
    if (first.ref !== work && first.ref !== decision) continue
    if (hits.get(work) < .20 || hits.get(decision) < .16) return
    if (generation.eligible.some(r =>
      (r.kind === 'work' && r.ref !== work && hits.get(r.ref) >= hits.get(work)) ||
      (r.kind === 'minutes' && r.ref !== decision && hits.get(r.ref) >= hits.get(decision)))) return
    return { work, decision, links }
  }
}

// A high score on an existing recovery can still reflect just one side
// of a phrase. Only veto when the full pool was scored in the other
// language and the proposed work or clause has one unambiguous heading.
const minimumLead = .025
export function challengeFor(choice, evidence, generation, hard, groups) {
  if (!choice) return
  if (['cross_language_comparison', 'cross_language_current', 'cross_language_headings'].includes(choice.reason)) {
    const work = choice.refs[1]
    const alternatives = choice.alternatives ?? generation.eligible
      .filter(r => r.kind === 'work' && r.ref !== work).map(r => comparisonTitle(generation.eligible, r.ref))
    return { work, required:true, alternatives, minimumLead }
  }
  // A focused retry changes the trace label. It must not remove a veto
  // that would apply to the very same strong work/decision pair.
  if (!['cross_language', 'cross_language_linked', 'cross_language_focused'].includes(choice.reason) ||
      evidence?.length !== generation.eligible.length) return
  const links = groups ?? comparisonLinks(generation, hard)
  if (!links) return
  for (const [work, [current]] of links) {
    if (choice.refs[0] !== work && choice.refs[0] !== current) continue
    if ((choice.reason === 'cross_language_linked' || choice.refs.length > 1) &&
        (choice.refs[0] !== current || choice.refs[1] !== work)) return
    return { work, required:false }
  }
}

// Only challenge a proposal already backed by verified relations. A missing
// measurement cannot license a new pair or contradict a prior strong hit.
export function unsupportedTerm(proof) {
  return Number.isFinite(proof?.alignment) && proof.alignment < .10
}

export function comparisonVerdict(choice, title, proof, alternatives) {
  if (!Number.isFinite(proof?.alignment) || proof.alignment > 2.000002)
    return { accepted:false, reason:'alignment_unavailable' }
  if (unsupportedTerm(proof)) return { accepted:false, reason:'term_alignment' }
  if (!Number.isFinite(proof?.margin) || proof.margin > 2.000002)
    return { accepted:false, reason:'fragment_unavailable' }
  if (proof.margin < minimumLead) return { accepted:false, reason:'fragment_lead' }
  const { score, others } = proof
  if (!Number.isFinite(score) || Math.abs(score) > 1.000001 ||
      !Array.isArray(others) || !others.length || others.length !== alternatives.length ||
      !others.every(s => Number.isFinite(s) && Math.abs(s) <= 1.000001))
    return { accepted:false, reason:'title_scores_unavailable' }
  const next = Math.max(...others)
  // Agreements in the summaries cannot break a tie in the isolated titles.
  if (Math.round((score - next) * 1e6) < minimumLead * 1e6)
    return { accepted:false, reason:'title_lead' }
  if (choice.reason !== 'cross_language_headings') return { accepted:true, reason:'confirmed' }
  // A distant, unrelated title is not evidence for the requested operation.
  // Reject all tied second places unless each is a genuine rival.
  if (score < .40) return { accepted:false, reason:'heading_floor' }
  if (!others.every((s, i) => s !== next || rivals(title, alternatives[i])))
    return { accepted:false, reason:'unrelated_runner_up' }
  return { accepted:true, reason:'confirmed' }
}

export function confirmedComparison(choice, title, proof, alternatives) {
  return comparisonVerdict(choice, title, proof, alternatives).accepted
}
