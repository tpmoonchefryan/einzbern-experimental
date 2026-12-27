// SPDX-License-Identifier: Apache-2.0
// For a single, already verified run. This is an offline accounting tool.
// The uncommitted heartbeat mirror can never advance a checkpoint or clock.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const unsigned = n => Number.isSafeInteger(n) && n >= 0
const stamp = text => {
  assert(typeof text === 'string' && Number.isFinite(Date.parse(text)) &&
    new Date(text).toISOString() === text, 'expected UTC with milliseconds')
  return Date.parse(text)
}
function fields(value, keys) {
  assert(value && typeof value === 'object' && !Array.isArray(value))
  assert.deepEqual(Object.keys(value).sort(), keys.split(' ').sort())
}
const thresholds = { incremental:300_000, hourly:3_600_000, heartbeat:60_000 }

function measure(rows, clock, targetMs) {
  const late = []
  let maxMs = null, equal = 0
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i-1], next = rows[i]
    const gapMs = next[clock] - prev[clock]
    assert(unsigned(gapMs), 'reversed timestamps')
    maxMs = Math.max(maxMs ?? 0, gapMs)
    if (gapMs === targetMs) equal++
    if (gapMs > targetMs) late.push({
      from:prev.seq, to:next.seq, gapMs, completed:next.completed - prev.completed,
      ...(clock === 'beat' ? {} : { attempts:next.attempts - prev.attempts }),
    })
  }
  return { targetMs, count:Math.max(0, rows.length - 1), maxMs, equal, late }
}

// Use the first claim as the anchor for both the first incremental and
// the first full snapshot. Preserve the operator's adjacent-only series.
export function checkpointCadence(input) {
  fields(input, 'run start checkpoints')
  const { run, start, checkpoints } = input
  assert(typeof run === 'string' && run.length && Array.isArray(checkpoints) && checkpoints.length)
  const epoch = stamp(start)
  const anchor = { seq:0, created:epoch, committed:epoch, captured:0, attempts:0, completed:0 }
  const all = [anchor], increments = [anchor], full = [anchor]
  let terminal
  for (const row of checkpoints) {
    fields(row, 'run seq kind reason created committed captured attempts completed')
    const { seq, kind, reason, captured, attempts, completed } = row
    const previous = all.at(-1)
    assert(!terminal && row.run === run && seq === all.length, 'unexpected checkpoint')
    assert([attempts, completed, captured].every(unsigned) && attempts >= previous.attempts &&
      completed >= previous.completed && captured >= previous.captured, 'regressing state')
    const entry = { seq, captured, completed, attempts, created:stamp(row.created), committed:stamp(row.committed) }
    assert(entry.committed >= entry.created && entry.created >= previous.created &&
      entry.committed >= previous.committed, 'inconsistent commit time')
    all.push(entry)
    if (kind === 'incremental') {
      assert.equal(reason, seq === 1 ? 'first_formal_sample_committed' : 'scheduled_4m')
      increments.push(entry)
    } else {
      assert.equal(kind, 'hourly')
      if (reason === 'scheduled_1h_full') full.push(entry)
      else {
        assert(reason === 'phase_complete_final' || /^graceful_drain_final:.+/u.test(reason))
        terminal = entry
      }
    }
  }
  const series = (items, target) => ({
    capture:measure(items, 'captured', target),
    creation:measure(items, 'created', target),
    commit:measure(items, 'committed', target),
    adjacentCommit:measure(items.slice(1), 'committed', target),
    elapsedSinceLastCaptureMs:all.at(-1).captured - items.at(-1).captured,
  })
  return {
    run, through:all.at(-1).seq, capturedMs:all.at(-1).captured,
    terminal:terminal?.seq ?? null,
    adjacentAllCommits:measure(all.slice(1), 'committed', thresholds.incremental),
    incremental:series(increments, thresholds.incremental),
    full:series(full, thresholds.hourly),
  }
}

// The heartbeat may lag, be replaced or contain a partial trailing row.
// Missing samples are never converted into zero-length observations.
export function heartbeatCadence(run, items) {
  assert(typeof run === 'string' && run.length && Array.isArray(items))
  const rows = []
  for (const item of items) {
    fields(item, 'run utc completed')
    assert(item.run === run && unsigned(item.completed) &&
      (!rows.length || item.completed >= rows.at(-1).completed), 'foreign or regressing heartbeat')
    rows.push({ seq:rows.length + 1, beat:stamp(item.utc), completed:item.completed })
  }
  return { uncommitted:true, samples:rows.length, last:items.at(-1)?.utc ?? null,
    spacing:measure(rows, 'beat', thresholds.heartbeat) }
}

if (import.meta.main) {
  const { verified, heartbeats } = JSON.parse(readFileSync(0, 'utf8'))
  const result = checkpointCadence(verified)
  if (heartbeats !== undefined) result.heartbeats = heartbeatCadence(result.run, heartbeats)
  console.log(JSON.stringify(result))
}
