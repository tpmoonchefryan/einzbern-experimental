// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pairedTiming } from '../eval/advisory-timing.mjs'

function sample(arm) {
  const rows = []
  for (let step = 0; step < 8; step++) {
    const n = step % 4 < 2 ? 1 : 8
    const first = step < 4 ? 'A' : 'B'
    const changing = step % 2 === 1
    const observedMs = 5 + step + Number(arm === 'A')
    const totalMs = observedMs + (changing ? 10 : 0) + (step === 1 && arm === 'B' ? 100 : 0)
    for (let i = 0; i < n; i++)
      rows.push({ n, arm, changing, step, first, round: Number(step >= 4), turn: step * 2 + Number(first !== arm),
        observedMs, totalMs, ms: 2 + Number(arm === 'A') })
  }
  return { levels: [1, 8], recheck: true, rows }
}

test('paired W timings count every draft for commands and each wall bracket once', () => {
  const r = pairedTiming(sample('A'), sample('B'))
  assert.equal(r.pairs, 8)
  assert.equal(r.commands.B.n, 36)
  assert.equal(r.includingRecheck.B.n, 8)
  assert.equal(r.draftWeightedIncludingRecheck.B.n, 36)
  assert.equal(r.includingRecheck.B.p95, 116)
  assert.equal(r.draftWeightedIncludingRecheck.B.p95, 22)
  assert.equal(r.strata['8-true'].includingRecheck.B.n, 2)
  assert.equal(r.commandP95ByBurst.deltaMs.faster, 8)
  assert.equal(r.bracket.deltaMs.faster, 8)
  assert.equal(r.includingRecheck.deltaMs.faster, 7)
  assert.equal(r.includingRecheck.deltaMs.median, -1)
})

test('paired W timings reject a missing draft, a mismatched arm and inconsistent wall evidence', () => {
  for (const alter of [
    r => r.rows.pop(), r => r.rows.shift(), r => { r.rows.at(-1).totalMs++ },
    r => { r.rows[0].changing = true }, r => { r.rows[0].round = 1 }, r => { r.rows[0].ms = NaN },
    r => { r.rows[0].turn++ }, r => { r.levels = [8, 1] }, r => { r.recheck = false },
  ]) {
    const b = sample('B')
    alter(b)
    assert.throws(() => pairedTiming(sample('A'), b))
  }
})

test('per-draft timing retains individual elapsed waits and unknown queue measurements', () => {
  function measured(arm) {
    const data = sample(arm)
    data.headMode = 'draft'
    for (const [i, row] of data.rows.entries()) {
      row.kind = i % 2 ? 'minutes' : 'card'
      const first = { evidence:'verified', beforeMs:1, afterMs:2, commandMs:row.ms, totalMs:row.ms + 3 }
      row.interval = { first, elapsedMs:first.totalMs + (i === 0 ? 100 : 0) }
      if (i) row.worker = { queueMs: i }
    }
    return data
  }
  const a = measured('A'), b = measured('B')
  const report = pairedTiming(a, b).drafts
  assert.equal(report.logicalDrafts, 36)
  assert.equal(report.metrics.elapsedPath.B.n, 36)
  assert.equal(report.metrics.elapsedPath.B.p99, 105)
  assert.equal(report.metrics.betweenChecks.B.p99, 100)
  assert.equal(report.metrics.workerQueue.measuredPairs, 35)
  assert.equal(report.metrics.workerQueue.unmeasuredPairs, 1)
  assert.equal(report.byKind.card.logicalDrafts, 18)
  assert.equal(report.byKind.minutes.logicalDrafts, 18)
  b.rows[0].interval = undefined
  assert.throws(() => pairedTiming(a, b), /missing per-draft interval/)
})
