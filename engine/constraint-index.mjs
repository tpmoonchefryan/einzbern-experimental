// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util'
import { candidateAliases, constraintQuery, linkedSuccessors } from './delivery.mjs'
import { IndexTable, Postings } from './index-table.mjs'

const states = new WeakMap()

// The order of clauses matters for a bare minutes key. Observe their relative
// order while validating the incoming replacement, including reordered pages.
export function constraintOrder(previous) {
  const prior = states.get(previous)?.order
  const order = new Map()
  const moved = []
  let last = -1
  function observe(row) {
    if (row.kind !== 'minutes' && !row.decidedIn?.length) return
    order.set(row.ref, order.size)
    const before = prior?.get(row.ref)
    if (before < last) moved.push(row)
    else if (before !== undefined) last = before
  }
  return { order, moved, observe }
}

// A shared key can lose its ambiguity, or still have several clauses
// supporting the same owner. Count those contributions on collisions only.
function changeAlias(aliases, owned, key, target, include) {
  const name = key.normalize('NFKC').toUpperCase()
  const previous = aliases.get(name)
  if (!previous) {
    if (include) aliases.set(name, target)
    return
  }
  if (typeof previous === 'string' && !include) {
    aliases.set(name, undefined)
    return
  }
  let counts = previous
  if (!owned.has(counts)) {
    counts = new Map(typeof previous === 'string' ? [[previous, 1]] : previous)
    owned.add(counts)
  }
  const n = (counts.get(target) ?? 0) + (include ? 1 : -1)
  if (n) counts.set(target, n)
  else counts.delete(target)
  aliases.set(name, counts.size ? counts : undefined)
}

function uniqueAlias(entry) {
  if (typeof entry === 'string') return entry
  if (entry?.size === 1) return entry.keys().next().value
}

function aliasReader(aliases) {
  return { get: key => uniqueAlias(aliases.get(key)) }
}

export function maintainConstraints(gen, previous, changed, retired, { order, moved }) {
  const prior = states.get(previous?.constraints)
  const aliases = new IndexTable(prior?.aliases)
  const owned = new WeakSet()
  const byMinutes = new IndexTable(prior?.byMinutes)
  const dependencies = new IndexTable(prior?.dependencies)
  const reverse = new Postings(prior?.reverse)
  const groups = new Map()
  const dirty = new Set()
  function invalidate(key) {
    for (const ref of prior?.reverse.get(key) ?? []) dirty.add(ref)
  }
  function clause(row, include) {
    const [id] = row.ref.split('#')
    if (!groups.has(id)) groups.set(id, new Set(byMinutes.get(id)))
    if (include) groups.get(id).add(row.ref)
    else groups.get(id).delete(row.ref)
  }
  function update(row, include, other) {
    candidateAliases(row, (key, target) => changeAlias(aliases, owned, key, target, include))
    if (row.kind === 'minutes' && other?.kind !== 'minutes') clause(row, include)
    if (!other || row.status !== other.status || row.successor !== other.successor) invalidate(row.ref)
    if (row.decidedIn?.length && !isDeepStrictEqual(row.decidedIn, other?.decidedIn)) dirty.add(row.ref)
  }
  if (prior) {
    for (const row of retired) update(row, false, gen.byRef.get(row.ref))
    for (const row of changed) update(row, true, previous.byRef.get(row.ref))
    for (const row of moved) if (row.kind === 'minutes') clause(row, true)
  } else {
    for (const row of gen.pool) update(row, true)
  }
  for (const [id, group] of groups) {
    const refs = [...group].sort((a, b) => order.get(a) - order.get(b))
    byMinutes.set(id, refs.length ? refs : undefined)
    invalidate(id)
  }

  // Revisit only sources that cited a changed group, clause or successor.
  // Track absent targets too, so later repairs remove a previous veto.
  let linked = prior?.linked ?? new Map()
  let broken = prior?.broken ?? new Map()
  let reorder = moved.length > 0
  function replace(map, ref, values, original) {
    if (isDeepStrictEqual(map.get(ref) ?? [], values)) return map
    if (map === original) map = new Map(map)
    if (values.length) {
      if (!map.has(ref)) reorder = true
      map.set(ref, values)
    } else map.delete(ref)
    return map
  }
  for (const ref of dirty) {
    const row = gen.byRef.get(ref)
    const next = new Set()
    const missing = []
    const links = row?.decidedIn?.length ? linkedSuccessors(row, gen.byRef, byMinutes, missing, next) : []
    const before = dependencies.get(ref)
    for (const key of before ?? []) if (!next.has(key)) reverse.update(key, ref, false)
    for (const key of next) if (!before?.has(key)) reverse.update(key, ref, true)
    dependencies.set(ref, next.size ? next : undefined)
    linked = replace(linked, ref, links, prior?.linked)
    broken = replace(broken, ref, missing, prior?.broken)
  }
  function ordered(map) {
    if (!prior || !reorder || map.size < 2) return map
    return new Map([...map].sort(([a], [b]) => order.get(a) - order.get(b)))
  }
  linked = ordered(linked)
  broken = ordered(broken)
  const missing = prior?.broken === broken ? prior.missing : [...new Set([...broken.values()].flat())]
  const query = constraintQuery(gen.byRef, byMinutes, aliasReader(aliases), linked, missing)
  states.set(query, { order, aliases, byMinutes, dependencies, reverse, linked, broken, missing })
  gen.delta.relinkedRows = dirty.size
  return query
}
