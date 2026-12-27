// SPDX-License-Identifier: Apache-2.0
// Disposable W evaluation only. The independent calls are never shared
// between drafts, never used to populate a model response or grant a write.
import assert from 'node:assert/strict'

export function boundHead(body, scope) {
  if (!body || typeof body.headEventHash !== 'string' || !/^[a-f0-9]{64}$/u.test(body.headEventHash))
    return { error:'missing' }
  if (!['workspaceId', 'projectId'].every(key =>
    typeof scope?.[key] === 'string' && scope[key].length && scope[key] === body[key]))
    return { error:'scope' }
  return { head:body.headEventHash }
}

export async function observeHead(read, scope) {
  const start = performance.now()
  const { error, body } = await read()
  const ms = Math.round(performance.now() - start)
  return { ms, ...boundHead(error ? null : body, scope) }
}

// The laboratory performs a single, known sequence of acknowledged changes.
// An answer outside the observed interval cannot be called a harmless race.
export function assessInterval(attempt, visible, validRefs) {
  const { before, after, totalMs } = attempt.interval
  const order = [...visible.keys()]
  const left = order.indexOf(before.head), right = order.indexOf(after.head)
  const at = order.indexOf(attempt.head)
  let evidence
  if (before.error === 'scope' || after.error === 'scope') evidence = 'mismatch'
  else if (before.error || after.error) evidence = 'missing'
  else if (left < 0 || left > right) evidence = 'mismatch'
  else if (!attempt.valid) evidence = 'invalid'
  else if (!validRefs || at < left || at > right) evidence = 'mismatch'
  else if (left !== right) evidence = 'changed'
  else evidence = 'verified'
  return { evidence, beforeMs:before.ms, afterMs:after.ms, commandMs:attempt.ms, totalMs }
}

export function summarizeIntervals(rows) {
  if (rows.every(r => !r.interval)) return undefined
  assert(rows.length && rows.every(r => r.interval))
  const summary = { total:rows.length, first:{}, repeat:{}, rechecked:0, verified:0, failed:0,
    readbacks:0, p95FirstMs:0, p95ActiveMs:0, p95ElapsedMs:0 }
  const initial = [], active = [], elapsed = []
  const add = (bucket, measurement, ms) => {
    const { evidence, beforeMs, afterMs, commandMs, totalMs } = measurement
    assert(['missing', 'mismatch', 'invalid', 'changed', 'verified'].includes(evidence))
    assert([beforeMs, afterMs, commandMs, totalMs].every(n => Number.isSafeInteger(n) && n >= 0))
    assert.equal(commandMs, ms)
    assert(totalMs + 2 >= beforeMs + afterMs + commandMs)
    bucket[evidence] = (bucket[evidence] ?? 0) + 1
    summary.readbacks += 2
  }
  for (const row of rows) {
    const { first, repeat, elapsedMs } = row.interval
    add(summary.first, first, row.ms)
    assert.equal(Boolean(repeat), Boolean(row.checked))
    if (repeat) {
      add(summary.repeat, repeat, row.checked.ms)
      summary.rechecked++
    }
    const activeMs = first.totalMs + (repeat?.totalMs ?? 0)
    assert(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs + 1 >= activeMs)
    initial.push(first.totalMs)
    active.push(activeMs)
    elapsed.push(elapsedMs)
    // A second success cannot erase missing evidence or an observed conflict.
    const acceptable = first.evidence === 'verified' || (first.evidence === 'changed' && repeat)
    const verified = acceptable && (!repeat || repeat.evidence === 'verified' && row.checked.evidence === 'verified')
    if (verified) summary.verified++
    else summary.failed++
  }
  const p95 = v => v.sort((a,b) => a - b)[Math.ceil(v.length * .95) - 1]
  summary.p95FirstMs = p95(initial)
  summary.p95ActiveMs = p95(active)
  summary.p95ElapsedMs = p95(elapsed)
  return summary
}
