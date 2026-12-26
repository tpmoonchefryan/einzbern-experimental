// SPDX-License-Identifier: Apache-2.0
// Only use an English/Han recheck after ordinary lexical evidence was insufficient.
// Numeric scores never establish authority, eligibility, or a link between records.
function repeatsWork(card, work) {
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const title = normalize(work.title ?? '')
  return !title || normalize(card.title).includes(title)
}

export function semanticChoice(evidence, pool, links, slots) {
  if (!evidence?.length || slots <= 0) return
  const [first, second, third] = evidence
  const selected = new Map(evidence.map(item => [item.ref, item.score]))
  const viable = pool.filter(c => c.status === 'valid' && selected.has(c.ref))
  if (selected.size !== evidence.length || viable.length !== selected.size) return
  // A work item and its decision can repeat the same words. Treat the two
  // scores as one signal unless corroborated by a distinct project card.
  // Use only the engine's work-to-successor links. A tie across topics stays silent.
  if (second && slots >= 2 && first.score >= 0.28 && second.score >= 0.24 &&
      first.score - (third?.score ?? 0) >= 0.05) {
    const pair = viable.filter(c => c.ref === first.ref || c.ref === second.ref)
    const work = pair.find(c => c.kind === 'work')
    const decision = pair.find(c => c.kind === 'minutes')
    if (work && decision && links.get(work.ref)?.includes(decision.ref)) {
      const refs = [decision.ref, work.ref]
      // A project-local card can occupy the last optional slot only if its title
      // names this exact work key and there is no competing card. It is never pinned.
      const related = pool.filter(c => c.status === 'valid' && c.kind === 'card' &&
        c.scope === 'project' && work.key?.length >= 6 &&
        c.title?.split(/[^A-Za-z0-9_:-]+/u).includes(work.key))
      const hasCard = related.length === 1 && selected.get(related[0].ref) >= 0.15 &&
        !repeatsWork(related[0], work)
      // A title reference alone cannot choose between competing work items.
      const corroborated = hasCard &&
        !pool.some(c => c.kind === 'work' && c.status === 'valid' && c !== work)
      const strong = first.score >= 0.47 ||
        (first.score >= 0.35 && first.pair_floor >= 0.84 && first.pair_gap >= 0.025)
      if (corroborated || strong) {
        if (slots > 2 && hasCard) refs.push(related[0].ref)
        return { refs, reason: 'cross_language_linked' }
      }
    }
  }
  const agreement = first.score >= 0.35 && first.dense >= 0.84 && first.gap >= 0.025
  if ((first.score >= 0.47 || agreement) && first.score - (second?.score ?? 0) >= 0.07) {
    return { refs: [first.ref], reason: 'cross_language' }
  }
}
