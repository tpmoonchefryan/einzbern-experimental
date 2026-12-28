// SPDX-License-Identifier: Apache-2.0
// Explicit local observations use their own table. Legacy delivery counters,
// model answers and an emit event cannot attest use by a host.
import { closeSync, existsSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readTaskInput } from '../hosts/task-input.mjs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'
import { consent } from '../traces/consent.mjs'
import { checkObservationRow, observationKeys, readObservationProof } from './observation-evidence.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const schemaVersion = 'emx.observation.v1'

function privateStore(path, query) {
  let info = lstatSync(path, { throwIfNoEntry:false })
  if (!info && query) return
  if (!info) {
    try {
      closeSync(openSync(path, 'wx', 0o600))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    info = lstatSync(path)
  }
  requireValue(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
    !(info.mode & 0o077), 'unsafe_observation_store')
  return new DatabaseSync(path, { readOnly:query })
}

// One source in one request has at most one observation per stage. New
// attempts receive distinct request IDs. A read may be the first independent
// witness. A correction closes the attempt, never rewrites its earlier score.
function requirePredecessor(seen, row) {
  if (row.previous) requireValue(!seen.size, 'observation_followup_order')
  switch (row.kind) {
    case 'candidate':
      requireValue(!seen.size, 'observation_order')
      break
    case 'delivery':
    case 'read':
      requireValue((row.kind === 'read' || seen.has('candidate')) &&
        !seen.has('answer') && !seen.has('action'), 'observation_order')
      break
    case 'answer':
      requireValue(seen.size > 0, 'observation_missing_parent')
      break
    case 'action':
      requireValue(seen.has('delivery') || seen.has('read'), 'observation_missing_input')
      break
    case 'correction':
      requireValue(seen.has('answer') || seen.has('action'), 'observation_missing_result')
      break
    default:
      throw new ReplayError('invalid_observation_stage')
  }
  requireValue(!seen.has('correction') && !seen.has(row.kind), 'observation_closed')
}

function checkRows(rows) {
  const seen = new Map()
  for (const row of rows) {
    checkObservationRow(row)
    requireValue(row.binding === rows[0].binding && row.target === rows[0].target &&
      row.version === rows[0].version && row.parent === (rows[seen.size - 1]?.id ?? null),
    'observation_chain_broken')
    requirePredecessor(seen, row)
    seen.set(row.kind, row)
  }
  return seen
}

function history(db, request, source) {
  return db.prepare('SELECT * FROM observations WHERE request=? AND source=? ORDER BY id').all(request, source)
}

function earlierAttempt(db, first) {
  if (!first.previous) return
  const rows = history(db, first.previous, first.source)
  const earlier = checkRows(rows)
  const correction = earlier.get('correction')
  requireValue(correction?.binding === first.binding && (!first.id || correction.id < first.id),
    'observation_correction_missing')
  return earlier
}

function record(db, event, value) {
  const { request, source, binding, target, proof, previous, kind, type } = event
  const rows = history(db, request, source)
  const seen = checkRows(rows)
  requireValue(!rows.length || rows[0].binding === binding, 'observation_source_changed')
  const duplicate = seen.get(kind)
  if (duplicate) {
    requireValue(duplicate.proof === proof && duplicate.previous === previous &&
      duplicate.value === value, 'observation_conflict')
    return { recorded:false, reason:'duplicate', id:duplicate.id, source }
  }
  requirePredecessor(seen, event)
  earlierAttempt(db, event)
  const parent = rows.at(-1)?.id ?? null
  const insert = db.prepare(`INSERT INTO observations
    (request, source, binding, target, version, kind, type, proof, value, previous, parent, at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
  const { lastInsertRowid } = insert.run(request, source, binding, target, version, kind, type, proof,
    value, previous, parent, Date.now())
  return { recorded:true, id:lastInsertRowid, source }
}

function result(row) {
  if (!row?.value) return 'unknown'
  return row.value === row.target ? 'matched' : 'different'
}

function recurrence(previous, current) {
  if (result(previous) !== 'different' || !current?.value) return 'unknown'
  if (result(current) === 'matched') return 'corrected'
  return previous.value === current.value ? 'repeated' : 'different_error'
}

function observations(db, scope) {
  const report = { sample:scope.sample, sources:[] }
  if (!db) return report
  const rows = db.prepare('SELECT * FROM observations WHERE request=? ORDER BY id').all(scope.request)
  for (const [source, group] of Map.groupBy(rows, row => row.source)) {
    const seen = checkRows(group)
    const prior = earlierAttempt(db, group[0])
    const answer = seen.get('answer')
    const action = seen.get('action')
    const observed = kind => seen.has(kind) ? 'observed' : 'unknown'
    report.sources.push({
      source, version:group[0].version, candidate:observed('candidate'),
      delivery:observed('delivery'), read:observed('read'), correction:observed('correction'),
      answer:result(answer), action:result(action),
      adopted:scope.sample === 'synthetic' ? 'unknown' : result(action),
      recurrence:{ answer:recurrence(prior?.get('answer'), answer), action:recurrence(prior?.get('action'), action) },
      events:group.map(({ id, at, kind, type }) => ({ id, at, kind, type })),
    })
  }
  return report
}

// No hook, model or socket call. Read the device choice before consuming
// input and again before commit, including after a wait on the writer lock.
export function observationCommand(operation, input = readTaskInput, proof = readObservationProof) {
  requireValue(['observe', 'observations'].includes(operation), 'invalid_observation_operation')
  const query = operation === 'observations'
  const home = homedir()
  const device = join(home, '.einzbern')
  const directory = join(home, '.local/share/emx')
  const enabled = () => (!process.env.EINZBERN_HOME || process.env.EINZBERN_HOME === device) &&
    !existsSync(join(device, 'user-disabled')) && consent(directory)
  const generation = enabled()
  const disabled = { schemaVersion, recorded:false, reason:'telemetry_disabled' }
  if (!generation) return disabled
  const event = observationKeys(input(), generation, version, query)
  if (enabled() !== generation) return disabled
  const value = query ? null : event.verify(proof())
  if (enabled() !== generation) return disabled
  let db
  try {
    db = privateStore(join(directory, 'observations.sqlite'), query)
    if (!db) return { schemaVersion, ...observations(db, event) }
    db.exec('PRAGMA busy_timeout=250')
    if (enabled() !== generation) return disabled
    // A rejected first receipt must leave an empty, queryable journal.
    if (!query) db.exec(`CREATE TABLE IF NOT EXISTS observations (
      id INTEGER PRIMARY KEY, request TEXT NOT NULL, source TEXT NOT NULL,
      binding TEXT NOT NULL, target TEXT NOT NULL, version TEXT NOT NULL,
      kind TEXT NOT NULL, type TEXT NOT NULL, proof TEXT NOT NULL, value TEXT,
      previous TEXT, parent INTEGER, at INTEGER NOT NULL,
      UNIQUE(request, source, kind)
    ) STRICT`)
    db.exec(query ? 'BEGIN' : 'BEGIN IMMEDIATE')
    if (enabled() !== generation) return disabled
    const response = query ? observations(db, event) : record(db, event, value)
    if (enabled() !== generation) return disabled
    db.exec('COMMIT')
    return { schemaVersion, ...response }
  } catch (error) {
    if (error instanceof ReplayError) throw error
    throw new ReplayError('observation_store_unavailable')
  } finally {
    if (db?.isTransaction) db.exec('ROLLBACK')
    db?.close()
  }
}
