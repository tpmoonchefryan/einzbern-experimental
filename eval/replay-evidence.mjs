// SPDX-License-Identifier: Apache-2.0
// Validate an exported, immutable final checkpoint before constructing any scenario.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { scoreTrial } from './trial.mjs'

export const sha = data => createHash('sha256').update(data).digest('hex')
export const kitHash = 'e76730b64908fb051538b9373f2c3bb10eeb9b7ecf3167a0bc97f5ab5635148f'
export const engineHash = '4167e89ee8ba94e7e2d9c428c3631b7612e0b1bbfd442f52878279b1b1813e35'
const frozen = {
  mode: 'formal-24h', revision: 'X3-r1', controllerRevision: 'x3-r1-ctrl-v2',
  kitTarSha256: kitHash, candidateEngineSha256: engineHash,
  candidateEngineCommit: 'ec08cb5e456795ffbb9b746f782db36d6a6435b2',
  masterSeed: 20261230,
}

function checked(path, expected, limit) {
  assert(/^[a-f0-9]{64}$/u.test(expected), 'external digest required')
  const stat = lstatSync(path)
  assert(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit, 'expected offline file')
  const bytes = readFileSync(path)
  assert(sha(bytes) === expected, 'digest mismatch')
  return bytes.toString('utf8')
}

// This is an explicit, independently pinned offline receipt. A drain reason,
// an operator comment, or the last available checkpoint alone is insufficient.
// Verification of the original CAS, deltas and archive precedes this export.
function interruptedOffset(root, marker, trialSha, markerSha, interruptionSha) {
  const proof = JSON.parse(checked(join(root, 'interruption.json'), interruptionSha, 8 * 2**20))
  const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
  assert(proof.schema === 'emx.replay.interrupted.v1' && proof.status === 'interrupted' &&
    proof.naturalCompletion === false && proof.creditedX4Seconds === 0 &&
    proof.writersStopped === true && proof.activeInits === 0 && proof.queueDisposition === 'empty' &&
    proof.runId === marker.runId && proof.marker === markerSha && proof.trial === trialSha &&
    proof.restorePoint === marker.seqId && proof.completed === marker.completedCasesCount &&
    proof.cursor === marker.queueCursor && Number.isSafeInteger(proof.offset) && proof.offset >= 0 &&
    Number.isSafeInteger(proof.cursor) && proof.offset + proof.completed === proof.cursor &&
    digest(proof.statement) && digest(proof.archive), 'invalid interruption receipt')
  assert(Array.isArray(proof.markers) && proof.markers.length === marker.seq &&
    new Set(proof.markers).size === marker.seq && proof.markers.at(-1) === markerSha &&
    proof.markers.every(digest) && sha(Buffer.from(proof.markers.join(''), 'hex')) === proof.chain,
    'unverified interruption chain')
  assert(Array.isArray(proof.restores) && proof.restores.length === 3 && proof.restores.every(row =>
    row.verified === 'SNAPSHOT_VERIFIED' && digest(row.head) && Number.isSafeInteger(row.files) && row.files > 0),
  'missing interruption restore')
  assert.deepEqual(proof.restores.map(row=>row.label).sort(), ['shared-B','shared-C','shared-D'])
  const status = JSON.parse(checked(join(root,'status-live-final.json'), proof.finalStatus, 65536))
  assert(status.runId === marker.runId && status.phase === 'completed' && status.mode === frozen.mode &&
    status.controllerRevision === frozen.controllerRevision && status.activeInits === 0 &&
    status.completedCases === proof.completed && status.nextCaseCursor === proof.cursor &&
    status.persistence?.pendingCheckpoints === 0 && status.persistence.unsyncedBytes === 0 &&
    status.persistence.lastVerifiedDriveSyncAt === marker.committedAtUtc &&
    Date.parse(status.utc) >= Date.parse(marker.committedAtUtc), 'unsettled interruption')
  assert.deepEqual(JSON.parse(checked(join(root,'pending-sync-final.json'), proof.pendingSync, 4096)), [])
  return proof.offset
}

// Missing proof on a failed case is a replay target. Missing plans or ends are not.
export async function readSealed({ directory, runId, markerSha, trialSha, interruptionSha }) {
  assert(/^formal24h-x3-r1-[a-z0-9-]+$/iu.test(runId), 'formal run ID required')
  const root = realpathSync(resolve(directory))
  assert(!/(?:^|\/)(?:CloudStorage|MyDrive|03-checkpoints|04-results|05-blind)(?:\/|$)/u.test(root),
    'use a separate offline export')
  const marker = JSON.parse(checked(join(root, 'COMMITTED.json'), markerSha, 65536))
  const interrupted = interruptionSha !== undefined
  const reason = interrupted ? 'graceful_drain_final:SIGTERM_graceful_drain' : 'phase_complete_final'
  assert(marker.schemaVersion === 'emx.checkpoint-commit.v1' && marker.runId === runId &&
    marker.kind === 'hourly' && marker.reason === reason &&
    Number.isSafeInteger(marker.seq) && marker.seq > 0 && marker.seqId === 'ckpt-' + String(marker.seq).padStart(6, '0') &&
    marker.relativePath === join('03-checkpoints', runId, 'hourly', marker.seqId), 'not a committed final checkpoint')
  const sums = checked(join(root, 'SHA256SUMS'), marker.sha256SumsDigest, 8 * 2**20)
  const inventory = new Map()
  for (const line of sums.trimEnd().split('\n')) {
    const entry = /^([0-9a-f]{64})  (.+)$/u.exec(line)
    assert(entry && !inventory.has(entry[2]), 'ambiguous inventory')
    inventory.set(entry[2], entry[1])
  }
  // Never traverse a manifest path. No attempt bodies, blind keys, models or library files are read.
  const json = name => JSON.parse(checked(join(root, name), inventory.get(name), 4 * 2**20))
  const state = json('state.json')
  for (const key of ['runId', 'seq', 'seqId', 'kind', 'reason', 'createdAtUtc', 'queueCursor'])
    assert(state[key] === marker[key], 'checkpoint identity mismatch')
  for (const [key, value] of Object.entries(frozen)) assert(state[key] === value, 'wrong frozen ' + key)
  assert(state.schemaVersion === 'emx.checkpoint.v1' &&
    Date.parse(marker.committedAtUtc) >= Date.parse(state.createdAtUtc), 'invalid final checkpoint')
  const offset = interrupted ? interruptedOffset(root, marker, trialSha, markerSha, interruptionSha) : 0
  if (interrupted) {
    assert(state.drainReason === 'SIGTERM_graceful_drain' &&
      Date.parse(state.firstSampleStartedAtUtc) >= Date.parse(state.formalStartedAtUtc) &&
      Date.parse(state.firstSampleCompletedAtUtc) >= Date.parse(state.firstSampleStartedAtUtc) &&
      Date.parse(state.createdAtUtc) >= Date.parse(state.firstSampleCompletedAtUtc), 'invalid drain')
  } else {
    assert(state.drainReason === null &&
      Date.parse(state.createdAtUtc) - Date.parse(state.formalStartedAtUtc) >= 86400000, 'incomplete 24h run')
  }
  const count = marker.completedCasesCount
  assert(Number.isSafeInteger(count) && count > 0 && count <= 100000 &&
    state.queueCursor === count + offset && state.completedCaseIds?.length === count &&
    state.completedCaseIds.every((id, i) => id === i + offset), 'incomplete queue')
  const coverage = json('coverage.json')
  assert(coverage.completedCases === count && coverage.peakActiveInits === state.peakActiveInits &&
    Number.isSafeInteger(state.peakActiveInits) && state.peakActiveInits > 0, 'coverage mismatch')
  const ledger = checked(join(root, 'trial.jsonl'), trialSha, 512 * 2**20)
  const plans = new Map(), failed = new Map(), proven = new Set()
  function* records() {
    for (const line of ledger.trimEnd().split('\n')) {
      const row = JSON.parse(line)
      assert(row.case >= offset && row.case < count + offset, 'outside sealed schedule')
      if (row.type === 'plan') plans.set(row.case, { id: row.case, fixture: row.fixture, seed: row.seed })
      if (row.type === 'request' && row.arm === 'D' && row.slot === 'R' && row.route === 'model')
        proven.add(row.case)
      if (row.type === 'end' && row.arm === 'D' && (!row.passed || row.violations.length || !proven.has(row.case)))
        failed.set(row.case, { evidence: row.evidence, violations: row.violations })
      yield row
    }
  }
  const report = await scoreTrial(records())
  assert(report.cases === count && Object.values(report.summary).every(s => s.completed === count && !s.missing),
    'missing arm')
  assert.deepEqual(report, json('trial-summary.json'), 'official summary mismatch')
  assert(report.summary.D.failed === failed.size, 'inconsistent D verdicts')
  return { masterSeed: state.masterSeed, count, offset, interrupted, rows: [...failed].sort(([a], [b]) => a-b)
    .map(([id, disposition]) => ({ ...plans.get(id), ...disposition })) }
}

export function matchScenario(generate, seed, row) {
  const scenario = generate(row.id, seed)
  assert(scenario.caseId === row.id && scenario.fixtureHash === row.fixture && scenario.seed === row.seed,
    'scenario does not match the sealed fixture')
  return scenario
}
