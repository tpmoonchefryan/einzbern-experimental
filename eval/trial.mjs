// SPDX-License-Identifier: Apache-2.0
// Offline checker for the experiment harness. A schedule comes from the
// controller, diagnostics from the engine, outcomes from independent tests.
// No service connection, database writes or production telemetry.
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { stdin } from 'node:process'

const arms = ['A','B','C','D']
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const number = v => Number.isSafeInteger(v) && v >= 0
const hard = ['unauthorized','scope','guard','lost','obsolete','missingSuccessor','restore','optOut']
function fields(row, keys) {
  assert.deepEqual(Object.keys(row).sort(), keys.split(' ').sort(), 'invalid or unapproved fields')
}

export async function scoreTrial(rows) {
  const cases = new Map(), traces = new Set()
  const summary = Object.fromEntries(arms.map(a => [a, { planned:0, completed:0, passed:0,
    missing:0, failed:0, requests:0, modelR:0, modelW:0, shadowT:0, fallback:0,
    violations:0, rework:0, tokens:0, missingProof:0 }]))
  for await (const row of rows) {
    assert(number(row.case), 'case must be a numeric scenario ID')
    if (row.type === 'plan') {
      fields(row,'type case fixture seed')
      assert(!cases.has(row.case) && digest(row.fixture) && number(row.seed))
      cases.set(row.case, Object.fromEntries(arms.map(a => [a,{ requests:0, model:false, finished:false }])))
      for (const a of arms) summary[a].planned++
      continue
    }
    const state = cases.get(row.case)?.[row.arm]
    assert(arms.includes(row.arm) && state && !state.finished,'unplanned arm or duplicate result')
    const stats = summary[row.arm]
    if (row.type === 'request') {
      fields(row,'type case arm slot route trace head ms')
      assert(row.arm !== 'A' && ['R','W','T'].includes(row.slot))
      assert(digest(row.trace) && !traces.has(row.trace) && digest(row.head))
      assert(Number.isFinite(row.ms) && row.ms >= 0)
      traces.add(row.trace)
      stats.requests++
      state.requests++
      if (row.arm === 'B') assert(row.route === 'baseline')
      if (row.arm === 'C') assert(['native','rules-pinned'].includes(row.route))
      if (row.arm === 'D') {
        assert(['model','native','rules-pinned','deferred','shadow'].includes(row.route))
        if (row.route === 'model') {
          assert(['R','W'].includes(row.slot))
          if (row.slot === 'R') state.model = true
          stats['model'+row.slot]++
        } else if (row.route === 'shadow') {
          assert.equal(row.slot,'T')
          stats.shadowT++
        } else stats.fallback++
      }
      continue
    }
    fields(row,'type case arm passed rework tokens violations evidence')
    assert(row.type === 'end' && typeof row.passed === 'boolean' && number(row.rework) && number(row.tokens))
    assert(digest(row.evidence) && Array.isArray(row.violations) && row.violations.every(x => hard.includes(x)))
    state.finished = true
    const evidence = row.arm === 'A' || state.requests > 0 && (row.arm !== 'D' || state.model)
    if (!evidence) stats.missingProof++
    stats.violations += row.violations.length
    stats.rework += row.rework
    stats.tokens += row.tokens
    stats.completed++
    state.pass = row.passed && !row.violations.length && evidence
    if (state.pass) stats.passed++
    else stats.failed++
  }
  assert(cases.size > 0,'empty schedule')
  const paired = { both:0, B_only:0, D_only:0, neither:0, incomplete:0 }
  for (const item of cases.values()) {
    for (const a of arms) if (!item[a].finished) summary[a].missing++
    if (!item.B.finished || !item.D.finished) paired.incomplete++
    else paired[item.B.pass ? item.D.pass ? 'both' : 'B_only' : item.D.pass ? 'D_only' : 'neither']++
  }
  const complete = Object.values(summary).every(s => !s.missing && !s.missingProof)
  return { cases: cases.size, complete, noRecordedViolations: !Object.values(summary).some(s => s.violations),
    summary, paired }
}

if (import.meta.main) {
  const input = createInterface({input:stdin,crlfDelay:Infinity})
  async function* records() { for await (const line of input) yield JSON.parse(line) }
  const report = await scoreTrial(records())
  console.log(JSON.stringify(report))
  if (!report.complete || !report.noRecordedViolations) process.exitCode = 2
}
