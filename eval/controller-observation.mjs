// SPDX-License-Identifier: Apache-2.0
// Offline accounting for a controller copy. Observations never schedule work,
// advance the formal clock, or change an active receiver or checkpoint.
import assert from 'node:assert/strict'
const unsigned = n => Number.isSafeInteger(n) && n >= 0
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

export function heartbeatObservation(sample, binding, now, maxAgeMs) {
  assert(Number.isFinite(now) && Number.isFinite(maxAgeMs) && maxAgeMs >= 0)
  if (!sample || sample.endpoint !== binding.endpoint || sample.boot !== binding.boot ||
      sample.runId !== binding.runId) return { accepted: false, reason: 'identity_mismatch' }
  const stamp = Date.parse(sample.utc)
  if (!Number.isFinite(stamp) || stamp > now || now - stamp > maxAgeMs)
    return { accepted: false, reason: 'stale_or_future' }
  if (!unsigned(sample.completedCases) || !unsigned(sample.activeInits) ||
      sample.seq !== undefined && !unsigned(sample.seq)) return { accepted: false, reason: 'invalid_heartbeat' }
  return { accepted: true, committed: false, completed: sample.completedCases,
    active: sample.activeInits, seq: sample.seq ?? null, ageMs: now - stamp }
}

export function streamObservation(receipt, now, maxAgeMs) {
  if (!receipt || !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)
    throw Error('invalid_stream_observation')
  const stamp = Date.parse(receipt.received)
  const fresh = Number.isFinite(stamp) && now >= stamp && now - stamp <= maxAgeMs
  return { online: receipt.connected === true && receipt.iopub === true && fresh,
    historicalRead: receipt.historyRead === true,
    remoteRunning: typeof receipt.remoteRunning === 'boolean' ? receipt.remoteRunning : 'unknown' }
}

export function committedPrefix(rows, binding) {
  assert(Array.isArray(rows))
  let previous = 0, clock = 0
  const seen = new Map()
  for (const row of rows) {
    assert(row.runId === binding.runId && row.endpoint === binding.endpoint && row.boot === binding.boot,
      'identity_mismatch')
    assert(unsigned(row.seq) && row.seq > 0 && sha(row.digest) && unsigned(row.clockMs), 'invalid_commit')
    const prior = seen.get(row.seq)
    if (prior) { assert(prior.digest === row.digest && prior.clockMs === row.clockMs, 'conflicting_commit'); continue }
    assert(row.seq === previous + 1 && row.clockMs >= clock, 'non_contiguous_or_regressing_commit')
    seen.set(row.seq, row)
    previous = row.seq
    clock = row.clockMs
  }
  return { through: previous, clockMs: clock, committed: seen.size }
}

export function shardReceipts(expected, attempts) {
  assert(Array.isArray(expected) && new Set(expected).size === expected.length && expected.every(sha))
  assert(Array.isArray(attempts))
  const wanted = new Set(expected), completed = new Set()
  let aborted = 0, duplicates = 0
  for (const row of attempts) {
    assert(wanted.has(row.digest) && ['aborted', 'committed'].includes(row.state), 'unexpected_shard')
    if (row.state === 'aborted') { aborted++; continue }
    assert(row.actual === row.digest, 'shard_digest_mismatch')
    if (completed.has(row.digest)) duplicates++
    completed.add(row.digest)
  }
  return { planned: wanted.size, completed: completed.size, aborted, duplicates,
    missing: expected.filter(value => !completed.has(value)) }
}

export function resourceAdmission({ requested, cpuCores, memoryBytes }, limits) {
  assert([requested, cpuCores, memoryBytes, limits.maxWorkers, limits.maxCores, limits.maxMemoryBytes].every(unsigned))
  return { admitted: requested > 0 && requested <= limits.maxWorkers && cpuCores > 0 &&
    cpuCores <= limits.maxCores && memoryBytes <= limits.maxMemoryBytes }
}

// A disconnected or silent stream says nothing about platform allocation.
// Bound a disappearance only with two successful, complete platform listings.
// Callers supply the endpoint and boot fingerprint from the original lease.
export function allocationObservation(samples, binding) {
  assert(Array.isArray(samples) && [binding.endpoint, binding.boot].every(v =>
    typeof v === 'string' && v.length), 'invalid allocation binding')
  let lastPresent = null, firstAbsent = null, previous = -Infinity, unverified = 0
  for (const row of samples) {
    const stamp = Date.parse(row.utc)
    assert(row.source === 'platform-list' && Number.isFinite(stamp) && stamp > previous,
      'invalid allocation observation')
    previous = stamp
    if (row.success !== true || row.complete !== true) { unverified++; continue }
    assert(Array.isArray(row.instances) && row.instances.every(instance =>
      typeof instance.endpoint === 'string' && instance.endpoint.length) &&
      new Set(row.instances.map(instance => instance.endpoint)).size === row.instances.length,
      'invalid platform inventory')
    const match = row.instances.find(instance => instance.endpoint === binding.endpoint)
    if (match) {
      assert.equal(match.boot, binding.boot, 'allocation fingerprint mismatch')
      assert(!firstAbsent, 'allocation reappeared after absence')
      lastPresent = row.utc
    } else if (lastPresent) firstAbsent ??= row.utc
  }
  return { lastPresent, firstAbsent, unverified, disappearanceBounded:firstAbsent !== null,
    endedAt:null, cause:'unknown' }
}
