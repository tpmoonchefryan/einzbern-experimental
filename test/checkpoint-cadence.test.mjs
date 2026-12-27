// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { checkpointCadence, heartbeatCadence } from '../eval/checkpoint-cadence.mjs'

const run = 'synthetic-schedule'
const time = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()
const first = 'first_formal_sample_committed'
const hour = 'scheduled_1h_full'
function row(seq, captured, reason, stage = 1000, publish = 2000) {
  return { run, seq, completed:seq * 7, attempts:seq * 80, captured,
    kind:reason === first || reason === 'scheduled_4m' ? 'incremental' : 'hourly', reason,
    created:time(captured + stage), committed:time(captured + stage + publish) }
}
const check = (...checkpoints) => checkpointCadence({ run, start:time(0), checkpoints })
test('separate capture, staging and commit, including the time to the first full snapshot', () => {
  const got = check(row(1, 10_000, first), row(2, 3_600_100, hour, 3000, 3000),
    row(3, 7_200_200, hour, 1000, 1000), row(4, 7_440_000, 'graceful_drain_final:manual'))
  assert.equal(got.full.capture.late.length, 2)
  assert.equal(got.full.creation.late.length, 1)
  assert.equal(got.full.commit.late.length, 1)
  assert.equal(got.full.adjacentCommit.late.length, 0)
  assert.deepEqual(got.full.commit.late[0], {
    from:0, to:2, gapMs:3_606_100, completed:14, attempts:160,
  })
  assert.equal(got.full.commit.count, 2)
  assert.equal(got.capturedMs, 7_440_000)
  assert.equal(got.full.elapsedSinceLastCaptureMs, 239_800)
  assert.equal(got.terminal, 4)
})

test('a full snapshot between incrementals cannot hide a long incremental interval', () => {
  const got = check(row(1, 10_000, first), row(2, 310_000, 'scheduled_4m'),
    row(3, 500_000, hour), row(4, 660_000, 'scheduled_4m'))
  assert.equal(got.incremental.commit.equal, 1)
  assert.equal(got.incremental.commit.late.length, 1)
  assert.equal(got.incremental.commit.late[0].gapMs, 350_000)
  assert.equal(got.adjacentAllCommits.late.length, 0)
  assert.equal(got.terminal, null)
  assert.equal(got.full.adjacentCommit.maxMs, null)
})

test('reject gaps, changing runs, malformed times, regressing counters and a reopened run', () => {
  const a = row(1, 100, first), b = row(2, 200, 'scheduled_4m')
  for (const bad of [{ seq:3 }, { seq:1 }, { run:run + '-b' }, { kind:'hourly' },
    { captured:95 }, { created:time(1050) }, { committed:time(10) }, { created:'invalid' },
    { attempts:1 }, { completed:3 }, { completed:-1 }, { trial:'unexpected' }])
    assert.throws(() => check(a, { ...b, ...bad }))
  assert.throws(() => check(a, row(2, 200, 'phase_complete_final'), row(3, 1000, 'scheduled_4m')))
  assert.throws(() => check())
})

test('use the advisory heartbeat as a separate timeline only', () => {
  const a = { run, utc:time(0), completed:0 }
  const b = { run, utc:time(60000), completed:10 }
  const c = { run, utc:time(120001), completed:10 }
  const result = heartbeatCadence(run, [a, b, c])
  assert.equal(result.uncommitted, true)
  assert.equal(result.spacing.equal, 1)
  assert.deepEqual(result.spacing.late, [{ from:2, to:3, gapMs:60001, completed:0 }])
  assert.equal(heartbeatCadence(run, []).spacing.maxMs, null)
  for (const bad of [{ completed:1 }, { run:'other' }, { utc:time(1000) }])
    assert.throws(() => heartbeatCadence(run, [b, { ...c, ...bad }]))
})
