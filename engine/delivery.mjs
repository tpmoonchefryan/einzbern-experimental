import { formatRecallCandidateLine, recallCandidateEntries, recallCandidateRef } from '../.baselines/einzbern/dist/build/packages/core/src/recall-inputs.js'
import { requireValue } from '../runtime/contract.mjs'

export function candidateHits(candidates) {
  return new Map(candidates.filter(c => c.status === 'valid').map(c => {
    const item = { id: c.ref, kind: c.kind, key: c.key, title: c.title, recordKind: c.recordKind }
    return [c.ref, item]
  }))
}

export function nativeRefs(native) {
  return native.context.map(line => line.split(' · ').at(-1))
}

// Only explicit identifiers and links supplied by E can add a hard requirement.
export function constraints(candidates, query, native = []) {
  return compileConstraints(candidates)(query, native)
}

export function compileConstraints(candidates) {
  const byId = new Map(candidates.map(c => [c.ref, c]))
  const aliases = new Map()
  const byMinutes = new Map()
  const linked = new Map()
  const unresolved = []
  for (const item of candidates) {
    aliases.set(item.ref.toUpperCase(), item.ref)
    if (item.kind === 'minutes') {
      const [id, clause] = item.ref.split('#')
      if (!byMinutes.has(id)) byMinutes.set(id, [])
      byMinutes.get(id).push(item.ref)
      aliases.set(item.key.toUpperCase() + '#' + clause, item.ref)
      aliases.set(item.key.toUpperCase(), id)
      aliases.set(id.toUpperCase(), id)
    } else {
      aliases.set(item.key.toUpperCase(), item.ref)
    }
  }
  function successor(ref) {
    const visited = new Set()
    let current = byId.get(ref)
    while (current && current.status !== 'valid') {
      requireValue(!visited.has(current.ref), 'successor_cycle')
      visited.add(current.ref)
      if (!current.successor) return null
      current = byId.get(current.successor)
      if (!current) unresolved.push(ref)
    }
    return current?.ref ?? null
  }
  for (const item of candidates) {
    const refs = new Set()
    for (const link of item.decidedIn ?? []) {
      for (const ref of byMinutes.get(link) ?? [link]) {
        if (byId.get(ref)?.status !== 'obsolete') continue
        const valid = successor(ref)
        if (valid) refs.add(valid)
      }
    }
    if (refs.size) linked.set(item.ref, [...refs])
  }
  const missing = [...new Set(unresolved)]
  return (query, native = []) => {
    unresolved.length = 0
    unresolved.push(...missing)
    const pins = new Set()
    const named = new Set()
    for (const token of query.match(/[A-Za-z0-9_:/-]+(?:#D\d+)?/giu) ?? []) {
      const ref = aliases.get(token.toUpperCase())
      if (!ref) continue
      named.add(ref)
      const group = byMinutes.get(ref)
      const targets = group ? group.filter(r => native.includes(r)) : [ref]
      if (group && !targets.length) targets.push(group.find(r => byId.get(r).status === 'valid') ?? group[0])
      for (const target of targets) {
        const active = successor(target)
        if (active) pins.add(active)
        for (const next of linked.get(target) ?? []) pins.add(next)
      }
    }
    return { pins: [...pins], links: linked, named: [...named], unresolved: [...new Set(unresolved)] }
  }
}

export function deliver(hits, constraints, selected, budget, limit = Infinity) {
  const required = new Set(constraints.pins)
  for (const ref of selected) {
    for (const next of constraints.links.get(ref) ?? []) required.add(next)
  }
  requireValue(required.size <= limit, 'mandatory_exceeds_limit')
  const order = [...new Set([...required, ...selected])]
  const entries = recallCandidateEntries(order.map(ref => {
    requireValue(hits.has(ref), 'unknown_delivery_ref')
    return hits.get(ref)
  }), budget)
  // A linked successor can consume an optional slot. Never trim the required prefix.
  const packed = entries.slice(0, limit)
  const refs = packed.map(e => recallCandidateRef(e.hit))
  const omitted = new Set(entries.slice(limit).map(e => recallCandidateRef(e.hit)))
  const context = packed.map(e => e.line)
  const bytes = Buffer.byteLength(context.join('\n'))
  requireValue(bytes <= budget && [...required].every(ref => refs.includes(ref)), 'mandatory_over_budget')
  const decisions = order.map(ref => ({
    ref, bytes: Buffer.byteLength(formatRecallCandidateLine(hits.get(ref))),
    required: required.has(ref), reason: refs.includes(ref) ? 'packed' : omitted.has(ref) ? 'over_limit' : 'over_budget',
  }))
  return { context, refs, bytes, decisions }
}
