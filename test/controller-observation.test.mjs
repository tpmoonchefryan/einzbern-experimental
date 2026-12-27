// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { heartbeatObservation, streamObservation, committedPrefix, shardReceipts, resourceAdmission } from '../eval/controller-observation.mjs'
const binding = { endpoint: 'cpu-lab', boot: 'synthetic-boot', runId: 'synthetic-run' }
const now = Date.parse('2026-01-01T01:00:00Z')
const heartbeat = { ...binding, utc: '2026-01-01T00:59:50Z', completedCases: 7, activeInits: 2 }
const digest = n => n.toString(16).padStart(64, '0')

test('optional heartbeat sequence never advances the committed clock; stale and foreign observations are rejected', () => {
  assert.deepEqual(heartbeatObservation(heartbeat, binding, now, 60000), {
    accepted: true, committed: false, completed: 7, active: 2, seq: null, ageMs: 10000,
  })
  for (const change of [{ endpoint: 'other' }, { boot: 'other' }, { runId: 'other' }])
    assert.equal(heartbeatObservation({ ...heartbeat, ...change }, binding, now, 60000).reason, 'identity_mismatch')
  for (const utc of ['bad', '2026-01-01T00:58:00Z', '2026-01-01T01:01:00Z'])
    assert.equal(heartbeatObservation({ ...heartbeat, utc }, binding, now, 60000).reason, 'stale_or_future')
  assert.equal(heartbeatObservation({ ...heartbeat, seq: -1 }, binding, now, 60000).reason, 'invalid_heartbeat')
})

test('historical catch-up and remote continuation do not establish an online stream', () => {
  const receipt = { connected: true, iopub: true, received: heartbeat.utc, remoteRunning: true }
  assert.equal(streamObservation(receipt, now, 45000).online, true)
  assert.deepEqual(streamObservation({ ...receipt, connected: false, historyRead: true }, now, 45000), {
    online: false, historicalRead: true, remoteRunning: true,
  })
  assert.equal(streamObservation({ ...receipt, received: '2026-01-01T00:00:00Z' }, now, 45000).online, false)
  assert.equal(streamObservation({}, now, 45000).remoteRunning, 'unknown')
})

test('duplicate commits are idempotent; gaps, drift, foreign instances and conflicting retries fail', () => {
  const a = { ...binding, seq: 1, clockMs: 10, digest: digest(1) }
  const b = { ...binding, seq: 2, clockMs: 20, digest: digest(2) }
  assert.deepEqual(committedPrefix([a, a, b], binding), { through: 2, clockMs: 20, committed: 2 })
  for (const rows of [[b], [a, { ...b, clockMs: 0 }], [a, { ...a, digest: digest(3) }], [{ ...a, boot: 'other' }]])
    assert.throws(() => committedPrefix(rows, binding))
})

test('interrupted and repeated shards remain distinct attempts; only verified commits complete the set', () => {
  const ids = [digest(1), digest(2)]
  const good = id => ({ digest: id, actual: id, state: 'committed' })
  const failed = { digest: ids[0], state: 'aborted' }
  assert.deepEqual(shardReceipts(ids, [failed, good(ids[0]), good(ids[0])]), {
    planned: 2, completed: 1, aborted: 1, duplicates: 1, missing: [ids[1]],
  })
  assert.equal(shardReceipts(ids, [failed, ...ids.map(good)]).missing.length, 0)
  assert.throws(() => shardReceipts(ids, [{ ...good(ids[0]), actual: digest(4) }]), /shard_digest_mismatch/)
  const limits = { maxWorkers: 8, maxCores: 8, maxMemoryBytes: 100 }
  assert.equal(resourceAdmission({ requested: 8, cpuCores: 8, memoryBytes: 100 }, limits).admitted, true)
  for (const change of [{ requested: 9 }, { cpuCores: 9 }, { memoryBytes: 101 }, { requested: 0 }])
    assert.equal(resourceAdmission({ requested: 8, cpuCores: 8, memoryBytes: 100, ...change }, limits).admitted, false)
})
