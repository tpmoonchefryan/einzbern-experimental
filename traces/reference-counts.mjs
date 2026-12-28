// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto'

const minute = /^(minutes:[a-z0-9][a-z0-9._-]*)(?:#D([1-9]\d*))?$/u
const card = /^(?:user\/)?(knowledge:[a-z0-9][a-z0-9._-]*)$/u
const work = /^work:[a-z0-9][a-z0-9._-]*$/u

// Count rows as returned, including repeated references. The calling site
// checks request order and scope. Never return any part of a reference or body.
export function countReferences(records, full) {
  const tally = { received:records.length, cards:0, work:0, current:0, obsolete:0,
    siblingHistory:0, unavailable:0, malformed:0 }
  for (const row of records) {
    if (row?.ok === false) {
      tally.unavailable++
      continue
    }
    const data = row?.record
    if (row?.ok !== true || typeof row.ref !== 'string' || typeof data?.id !== 'string') {
      tally.malformed++
      continue
    }
    if (row.kind === 'work' && work.test(row.ref) && row.ref === data.id) {
      tally.work++
      continue
    }
    // Entities count towards received, but they are neither cards nor
    // decision clauses. Keep the existing aggregate payload compatible.
    if (row.kind === 'project' || row.kind === 'tool') {
      if (row.ref !== data.id || !row.ref.startsWith(row.kind + ':') ||
          !data.name || typeof data.name !== 'string' || row.revision !== data.revision) tally.malformed++
      continue
    }
    if (row.kind === 'card') {
      if (card.exec(row.ref)?.[1] === data.id && typeof data.body === 'string' && data.body.length &&
          createHash('sha256').update(data.body).digest('hex') === data.bodySha256) tally.cards++
      else tally.malformed++
      continue
    }
    const match = minute.exec(row.ref)
    if (row.kind !== 'minutes' || match?.[1] !== data.id || !Array.isArray(data.decisions)) {
      tally.malformed++
      continue
    }
    // Numbered full reads can contain obsolete siblings. Neither a pointer
    // to a successor nor the history of another clause is the target status.
    const target = match[2] === undefined ? null : Number(match[2])
    const seen = new Set()
    let malformed = target !== null && !Number.isSafeInteger(target)
    for (const clause of data.decisions) {
      const n = clause?.number
      if (!Number.isSafeInteger(n) || n < 1 || seen.has(n)) {
        malformed = true
        continue
      }
      seen.add(n)
      if (target !== null && n !== target) {
        if (!full || !['valid', 'obsolete'].includes(clause.status)) malformed = true
        else if (clause.status === 'obsolete') tally.siblingHistory++
        continue
      }
      if (clause.status === 'obsolete') tally.obsolete++
      else if (clause.status === 'valid' ||
               (!full && target === null && !Object.hasOwn(clause, 'status'))) tally.current++
      else malformed = true
    }
    if (malformed) tally.malformed++
    if (!seen.size || target !== null && !seen.has(target)) tally.unavailable++
  }
  return tally
}

export const referenceFields = Object.freeze(['requested', 'bytes', ...Object.keys(countReferences([], false))])
