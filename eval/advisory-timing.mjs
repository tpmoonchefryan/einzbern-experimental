// SPDX-License-Identifier: Apache-2.0
// Offline re-analysis of two completed arm logs. A burst bracket is one wall
// measurement, even when it appears on every draft covered by that bracket.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { summarizeAudits, summarizeIntervals } from './advisory-heads.mjs'

const quantile = (values, p) => {
  assert(values.length && values.every(ms => Number.isFinite(ms) && ms >= 0))
  return [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]
}
function distribution(values) {
  return { n: values.length, p50: quantile(values, .5), p95: quantile(values, .95), p99: quantile(values, .99) }
}
function delta(pairs) {
  const diff = pairs.map(([a, b]) => b - a).sort((a, b) => a - b)
  const n = diff.length
  return { pairs: n, faster: diff.filter(x => x < 0).length, slower: diff.filter(x => x > 0).length,
    ties: diff.filter(x => x === 0).length,
    median: (diff[Math.floor(n / 2)] + diff[Math.floor((n - 1) / 2)]) / 2 }
}
function burst(group, arm) {
  const r = group[0]
  assert(r && r.arm === arm && Number.isSafeInteger(r.n) && r.n === group.length)
  assert(['A', 'B'].includes(r.first) && typeof r.changing === 'boolean')
  for (const row of group) {
    for (const k of ['step', 'arm', 'first', 'n', 'changing', 'round', 'turn', 'observedMs', 'totalMs'])
      assert.equal(row[k], r[k], 'inconsistent bracket: ' + k)
  }
  assert(Number.isFinite(r.observedMs) && r.totalMs >= r.observedMs && r.observedMs >= 0)
  const times = group.map(row => row.ms)
  return { step: r.step, first: r.first, n: r.n, changing: r.changing, round: r.round, turn: r.turn,
    commandP95: quantile(times, .95), bracket: r.observedMs, includingRecheck: r.totalMs, times }
}
function summarize(pairs) {
  const report = {}
  for (const [k, values] of [
    ['commandP95ByBurst', v => v.commandP95], ['bracket', v => v.bracket],
    ['includingRecheck', v => v.includingRecheck],
  ]) {
    const times = pairs.map(pair => pair.map(values))
    report[k] = { A: distribution(times.map(x => x[0])), B: distribution(times.map(x => x[1])),
      deltaMs: delta(times) }
  }
  for (const [k, values] of [
    ['commands', v => v.times], ['draftWeightedBracket', v => Array(v.n).fill(v.bracket)],
    ['draftWeightedIncludingRecheck', v => Array(v.n).fill(v.includingRecheck)],
  ]) report[k] = { A: distribution(pairs.flatMap(x => values(x[0]))),
    B: distribution(pairs.flatMap(x => values(x[1]))) }
  return report
}

function draftTimings(pairs) {
  const a = pairs.map(pair => pair[0]), b = pairs.map(pair => pair[1])
  const summaries = { A:summarizeIntervals(a), B:summarizeIntervals(b) }
  for (const [left, right] of pairs) assert.equal(left.kind, right.kind)
  const metrics = {
    firstPath:row => row.interval.first.totalMs,
    activePath:row => row.interval.first.totalMs + (row.interval.repeat?.totalMs ?? 0),
    elapsedPath:row => row.interval.elapsedMs,
    beforeRead:row => row.interval.first.beforeMs + (row.interval.repeat?.beforeMs ?? 0),
    afterRead:row => row.interval.first.afterMs + (row.interval.repeat?.afterMs ?? 0),
    command:row => row.interval.first.commandMs + (row.interval.repeat?.commandMs ?? 0),
    readOnlyRecheck:row => row.interval.repeat?.totalMs ?? 0,
    betweenChecks:row => Math.max(0, row.interval.elapsedMs - row.interval.first.totalMs -
      (row.interval.repeat?.totalMs ?? 0)),
    workerQueue:row => {
      const values = [row.worker?.queueMs, ...(row.checked ? [row.checked.worker?.queueMs] : [])]
      return values.every(ms => Number.isFinite(ms) && ms >= 0) ? values.reduce((x,y) => x+y, 0) : null
    },
  }
  const result = { logicalDrafts:pairs.length, intervals:summaries, metrics:{} }
  for (const [name, metric] of Object.entries(metrics)) {
    const values = pairs.map(pair => pair.map(metric))
    const valid = values.filter(pair => pair.every(ms => Number.isFinite(ms) && ms >= 0))
    result.metrics[name] = { measuredPairs:valid.length, unmeasuredPairs:values.length - valid.length,
      ...(valid.length ? { A:distribution(valid.map(pair => pair[0])), B:distribution(valid.map(pair => pair[1])),
        deltaMs:delta(valid) } : {}) }
  }
  if (pairs.some(pair => pair.some(row => row.audit))) {
    assert(pairs.every(pair => pair.every(row => row.audit)))
    result.audits = { A:summarizeAudits(a.map(row => row.audit)), B:summarizeAudits(b.map(row => row.audit)) }
  }
  return result
}

export function pairedTiming(left, right) {
  for (const key of ['levels', 'fixture', 'bank', 'varied', 'cold', 'recheck', 'delayMs', 'writes',
    'selectedKind', 'readbacks', 'headMode']) assert.deepEqual(left[key], right[key])
  const steps = records => Map.groupBy(records.rows, r => r.step)
  const a = steps(left), b = steps(right), count = a.size
  assert(count && count === b.size && count % (4 * left.levels.length) === 0)
  const pairs = []
  for (let i = 0; i < count; i++) {
    const x = burst(a.get(i), 'A'), y = burst(b.get(i), 'B')
    for (const k of ['step', 'n', 'round', 'first', 'changing']) assert.equal(x[k], y[k])
    assert.equal(x.turn, 2 * i + Number(x.first === 'B'))
    assert.equal(y.turn, 2 * i + Number(y.first === 'A'))
    assert(left.levels.includes(x.n))
    pairs.push([x, y])
  }
  const strata = {}
  for (const n of left.levels) for (const changing of [false, true]) {
    const subset = pairs.filter(([x]) => x.n === n && x.changing === changing)
    assert.equal(subset.length, count / (2 * left.levels.length))
    assert.equal(new Set(subset.map(([x]) => x.round)).size, subset.length)
    assert.equal(subset.filter(([x]) => x.first === 'B').length * 2, subset.length)
    strata[n + '-' + changing] = summarize(subset)
  }
  let drafts
  if ([...left.rows, ...right.rows].some(row => row.interval)) {
    assert([...left.rows, ...right.rows].every(row => row.interval), 'missing per-draft interval')
    const draftPairs = []
    for (let i = 0; i < count; i++) {
      const first = a.get(i), second = b.get(i)
      for (let j = 0; j < first.length; j++) draftPairs.push([first[j], second[j]])
    }
    drafts = draftTimings(draftPairs)
    drafts.byKind = Object.fromEntries(['minutes','card'].map(kind => {
      const subset = draftPairs.filter(pair => pair[0].kind === kind)
      return [kind, subset.length ? draftTimings(subset) : { logicalDrafts:0 }]
    }))
  }
  return { A: left.sha, B: right.sha, recheck: left.recheck, pairs: count, ...summarize(pairs), strata,
    ...(drafts ? { drafts } : {}) }
}

if (import.meta.main) {
  const load = arm => JSON.parse(readFileSync(join(process.argv[2], arm + '.json')))
  console.log(JSON.stringify(pairedTiming(load('A'), load('B')), null, 2))
}
