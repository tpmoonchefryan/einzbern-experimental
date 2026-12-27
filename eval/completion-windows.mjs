// SPDX-License-Identifier: Apache-2.0
// For authorized, externally verified and released checkpoint prefixes only.
// Input is restricted to trial end rows and the cumulative completed-case sets.
// Descriptive raw counts do not replace the independent proof or release gates.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'

const arms = ['A', 'B', 'C', 'D']
const violations = new Set(['unauthorized', 'scope', 'guard', 'lost', 'obsolete',
  'missingSuccessor', 'restore', 'optOut'])
const unsigned = n => Number.isSafeInteger(n) && n >= 0
const byArm = () => Object.fromEntries(arms.map(key => [key, 0]))

function keys(row, expected) {
  assert.deepEqual(Object.keys(row).sort(), expected.split(' ').sort(), 'unapproved fields')
}

function count(ids, finished) {
  const passed = byArm(), obsolete = byArm(), hard = byArm()
  for (const id of ids) for (const [arm, end] of finished.get(id)) {
    passed[arm] += Number(end.passed)
    obsolete[arm] += Number(end.obsolete)
    hard[arm] += Number(end.hard)
  }
  const ordered = [...ids].sort((a, b) => a - b)
  return { n:ids.size, passed, obsolete, hard, dRate:ids.size ? passed.D / ids.size : null,
    completedDigest:createHash('sha256').update(JSON.stringify(ordered)).digest('hex') }
}

export async function completionWindows(rows) {
  const finished = new Map(), complete = new Set(), windows = []
  let prev = new Set(), last = 0, atCut = false
  for await (const row of rows) {
    if (row.type === 'end') {
      keys(row, 'type case arm passed rework tokens violations evidence')
      assert(unsigned(row.case) && arms.includes(row.arm), 'invalid identity')
      assert(unsigned(row.tokens) && unsigned(row.rework) && typeof row.passed === 'boolean')
      assert(typeof row.evidence === 'string' && /^[a-f0-9]{64}$/u.test(row.evidence), 'invalid evidence')
      assert(Array.isArray(row.violations) && row.violations.every(v => violations.has(v)) &&
        new Set(row.violations).size === row.violations.length, 'invalid violation')
      const item = finished.get(row.case) ?? new Map()
      assert(!item.has(row.arm), 'duplicate end')
      item.set(row.arm, { passed:row.passed, hard:row.violations.length > 0, obsolete:row.violations.includes('obsolete') })
      finished.set(row.case, item)
      if (item.size === arms.length) complete.add(row.case)
      atCut = false
      continue
    }
    assert.equal(row.type, 'cut')
    keys(row, 'type seq completedCaseIds')
    assert(unsigned(row.seq) && row.seq > last, 'non-increasing checkpoint')
    assert(Array.isArray(row.completedCaseIds) && row.completedCaseIds.every(unsigned), 'invalid set')
    const ids = new Set(row.completedCaseIds)
    assert(ids.size === row.completedCaseIds.length, 'repeated completed case')
    assert(ids.isSupersetOf(prev), 'completed set regressed')
    assert(ids.size === complete.size && ids.isSubsetOf(complete), 'four-arm coverage mismatch')
    // A lower-numbered case may finish after higher-numbered ones.
    const added = ids.difference(prev)
    windows.push({ seq:row.seq, partial:finished.size - ids.size,
      window:count(added, finished), cumulative:count(ids, finished) })
    prev = ids
    last = row.seq
    atCut = true
  }
  assert(atCut, 'missing final checkpoint')
  assert.equal(windows.reduce((n, item) => n + item.window.n, 0), complete.size)
  return windows
}

if (import.meta.main) {
  async function* read() {
    for await (const line of createInterface({ input:process.stdin, crlfDelay:Infinity })) yield JSON.parse(line)
  }
  console.log(JSON.stringify(await completionWindows(read())))
}
