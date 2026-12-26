// SPDX-License-Identifier: Apache-2.0
// A second lookup over visible metadata only. It can change one optional slot,
// never the hard constraints, the eligible set, the byte budget or abstention.
const indexes = new WeakMap()
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()

function add(map, name, ref) {
  if (map.has(name) && map.get(name) !== ref) map.set(name, null)
  else map.set(name, ref)
}

// Adjacent identifiers may be separated by a short phrase in a mixed-language
// prompt. Keep ordered pairs, rejecting distant words and two generic short tokens.
function pairs(text) {
  const words = text.matchAll(/[a-z][a-z0-9_-]+/gu)
  const keys = []
  let last
  for (const word of words) {
    if (last && Math.max(last[0].length, word[0].length) >= 4 &&
        word.index - last.index - last[0].length <= 12) {
      keys.push(last[0] + ' ' + word[0])
    }
    last = word
  }
  return keys
}

function build(pool) {
  const titles = new Map()
  const tools = new Map()
  for (const { status, ref, title, kind } of pool) {
    if (status !== 'valid' || !title) continue
    const name = normalize(title)
    if (name.length >= 5) add(titles, name, ref)
    if (kind === 'card') for (const key of pairs(name)) add(tools, key, ref)
  }
  return { titles, tools }
}

export function focusedLookup(pool, query) {
  if (!indexes.has(pool)) indexes.set(pool, build(pool))
  const { titles, tools } = indexes.get(pool)
  const text = normalize(query)
  if (titles.has(text)) {
    const ref = titles.get(text)
    return ref ? { ref, reason: 'title' } : null
  }
  const matches = new Map()
  for (const key of pairs(text)) {
    const ref = tools.get(key)
    if (ref) matches.set(ref, key)
    if (matches.size > 1) return null
  }
  if (!matches.size) return null
  const [ref, term] = matches.entries().next().value
  return { ref, term, reason: 'tool' }
}

// Retry only a distinct term already present in the prompt. The second ranking
// has to support the same card independently. Never expand a title into a query.
export function retryTarget(pool, query) {
  const match = focusedLookup(pool, query)
  return match?.reason === 'tool' && match.term !== normalize(query) ? match : null
}

export function assist(pool, query, ranked, available) {
  if (!ranked.length) return { chosen: ranked }
  const match = focusedLookup(pool, query)
  if (!match || !available(match.ref)) return { chosen: ranked }
  const { ref, reason } = match
  if (reason === 'tool' && ranked.includes(ref)) return { chosen: ranked, focus: reason }
  const rest = ranked.filter(r => r !== ref).slice(0, ranked.length - 1)
  return { chosen: reason === 'title' ? [ref, ...rest] : [...rest, ref], focus: reason }
}
