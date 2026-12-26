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
  if (related.length === 1 && !repeatsWork(related[0], work)) return related[0]
}

function contrast(item, multiple, gap = 0) {
  return Number.isFinite(item.background_rms) && item.background_rms >= 0.05 &&
    Number.isFinite(item.background_peak) && item.score >= multiple * item.background_rms &&
    item.score - item.background_peak >= gap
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
  if (first.score >= 0.28 && second.score >= 0.24 && first.score - (third?.score ?? 0) >= 0.05) {
    const strong = first.score >= 0.47 ||
      (first.score >= 0.35 && first.pair_floor >= 0.84 && first.pair_gap >= 0.025)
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
  if (!soleWork || next.length !== 1 || work.ref !== first.ref || !cardSignal || !third ||
      cardSignal.score < 0.10 || evidence.length !== pool.length || pool.some(c => c.scope === 'user')) return
  if (first.score <= second.score || first.score - third.score < 0.10 || second.score <= third.score) return
  if (!contrast(first, 3.25, 0.08) && !(contrast(first, 2.5, 0.05) && contrast(second, 2.5, 0.05))) return
  const refs = [decision.ref, work.ref]
  if (slots > 2) refs.push(card.ref)
  return { refs, reason: 'cross_language_corroborated' }
}

export function semanticChoice(evidence, pool, links, slots) {
  if (!evidence?.length || slots <= 0) return
  const [first, second] = evidence
  const hits = new Map(evidence.map(item => [item.ref, item]))
  const viable = pool.filter(c => c.status === 'valid' && hits.has(c.ref))
  if (hits.size !== evidence.length || viable.length !== hits.size) return
  const linked = linkedChoice(evidence, pool, hits, links, slots)
  if (linked) return linked
  const agreement = first.score >= 0.35 && first.dense >= 0.84 && first.gap >= 0.025
  if ((first.score >= 0.47 || agreement) && first.score - (second?.score ?? 0) >= 0.07) {
    return { refs: [first.ref], reason: 'cross_language' }
  }
}
