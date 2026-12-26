import { recall, recallDocuments, resetRecallCache } from '../.baselines/einzbern/dist/build/packages/core/src/recall.js'
import { formatRecallCandidateLine, recallCandidateEntries, recallCandidateRef } from '../.baselines/einzbern/dist/build/packages/core/src/recall-inputs.js'
import { requireValue } from '../runtime/contract.mjs'

// Fixture projection only. An exported decision becomes a clause, other opaque IDs become cards.
function documents(candidates) {
  const minutes = new Map()
  const knowledge = []
  for (const { ref, key, title, text } of candidates) {
    const decision = /^(.+)#D([1-9]\d*)$/u.exec(ref)
    if (!decision) {
      knowledge.push({ id: ref, externalKey: key ?? ref, subject: title ?? text,
        summary: text, snippet: '', tags: [] })
      continue
    }
    const [, id, number] = decision
    if (!minutes.has(id)) {
      minutes.set(id, { id, externalKey: key ?? id, conferenceTitle: title ?? text,
        conferenceType: '', summary: '', outcomeClass: 'recorded',
        decisions: [], decisionNumbers: [], decisionMetadata: [] })
    }
    const record = minutes.get(id)
    requireValue(record.externalKey === (key ?? id) && Number.isSafeInteger(Number(number)), 'invalid_decision')
    record.decisions.push(text)
    record.decisionNumbers.push(Number(number))
    record.decisionMetadata.push({ title: title ?? text, tags: [] })
  }
  const result = recallDocuments({ minutes: [...minutes.values()], knowledge })
  requireValue(new Set(result.map(doc => doc.id)).size === result.length, 'ambiguous_document')
  return result
}

export function recallPool(candidates, query) {
  const docs = documents(candidates)
  const hits = new Map()
  for (const doc of docs) {
    if (doc.decisions) {
      for (const decision of doc.decisions) hits.set(decision.reference, { ...doc, decision })
    } else {
      hits.set(doc.id, doc)
    }
  }

  // Use the pinned in-memory FTS5 path without connecting to a library or a persistent index.
  try {
    const baseline = recall({ cacheKey: 'emx-offline', checkpoint: 'isolated',
      documents: () => docs, query })
    const rules = baseline.records.map(hit => ({ ref: recallCandidateRef(hit), score: hit.score }))
    requireValue(rules.every(item => hits.has(item.ref)), 'unmapped_rule_hit')
    return { hits, rules, reason: baseline.reasonCode }
  } finally {
    resetRecallCache()
  }
}

export function pack(hits, refs, budget, prefix = '') {
  requireValue(Number.isSafeInteger(budget) && budget >= 0 && typeof prefix === 'string', 'invalid_budget')
  requireValue(refs.every(ref => hits.has(ref)) && new Set(refs).size === refs.length, 'invalid_pack_refs')
  const ordered = refs.map(ref => hits.get(ref))
  const entries = recallCandidateEntries(ordered, budget, prefix)
  const lines = entries.map(entry => entry.line)
  const accepted = entries.map(entry => recallCandidateRef(entry.hit))
  const included = new Set(accepted)
  let used = 0
  const decisions = ordered.map(hit => {
    const ref = recallCandidateRef(hit)
    const formatted = formatRecallCandidateLine(hit)
    const bytes = formatted ? Buffer.byteLength(prefix + formatted) + Number(used > 0) : 0
    let reason = formatted ? 'over_budget' : 'empty_title'
    if (included.has(ref)) {
      used += bytes
      reason = 'packed'
    }
    return { ref, bytes, remaining: budget - used, reason }
  })
  requireValue(used === Buffer.byteLength(lines.join('\n')) && used <= budget, 'invalid_byte_count')
  return { refs: accepted, bytes: used, decisions }
}
