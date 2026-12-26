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

// Missing proof on a failed case is a replay target. Missing plans or ends are not.
export async function readSealed({ directory, runId, markerSha, trialSha }) {
  assert(/^formal24h-x3-r1-[a-z0-9-]+$/iu.test(runId), 'formal run ID required')
  const root = realpathSync(resolve(directory))
  assert(!/(?:^|\/)(?:CloudStorage|MyDrive|03-checkpoints|04-results|05-blind)(?:\/|$)/u.test(root),
    'use a separate offline export')
  const marker = JSON.parse(checked(join(root, 'COMMITTED.json'), markerSha, 65536))
  assert(marker.schemaVersion === 'emx.checkpoint-commit.v1' && marker.runId === runId &&
    marker.kind === 'hourly' && marker.reason === 'phase_complete_final' &&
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
  assert(state.schemaVersion === 'emx.checkpoint.v1' && state.drainReason === null &&
    Date.parse(marker.committedAtUtc) >= Date.parse(state.createdAtUtc) &&
    Date.parse(state.createdAtUtc) - Date.parse(state.formalStartedAtUtc) >= 86400000, 'incomplete 24h run')
  const count = marker.completedCasesCount
  assert(Number.isSafeInteger(count) && count > 0 && count <= 100000 &&
    state.queueCursor === count && state.completedCaseIds?.length === count &&
    state.completedCaseIds.every((id, i) => id === i), 'incomplete queue')
  const coverage = json('coverage.json')
  assert(coverage.completedCases === count && coverage.peakActiveInits === state.peakActiveInits &&
    Number.isSafeInteger(state.peakActiveInits) && state.peakActiveInits > 0, 'coverage mismatch')
  const ledger = checked(join(root, 'trial.jsonl'), trialSha, 512 * 2**20)
  const plans = new Map(), failed = new Map()
  function* records() {
    for (const line of ledger.trimEnd().split('\n')) {
      const row = JSON.parse(line)
      assert(row.case >= 0 && row.case < count, 'outside sealed schedule')
      if (row.type === 'plan') plans.set(row.case, { id: row.case, fixture: row.fixture, seed: row.seed })
      if (row.type === 'end' && row.arm === 'D' && (!row.passed || row.violations.length))
        failed.set(row.case, { evidence: row.evidence, violations: row.violations })
      yield row
    }
  }
  const report = await scoreTrial(records())
  assert(report.cases === count && Object.values(report.summary).every(s => s.completed === count && !s.missing),
    'missing arm')
  assert.deepEqual(report, json('trial-summary.json'), 'official summary mismatch')
  assert(report.summary.D.failed === failed.size, 'inconsistent D verdicts')
  return { masterSeed: state.masterSeed, count, rows: [...failed].sort(([a], [b]) => a-b)
    .map(([id, disposition]) => ({ ...plans.get(id), ...disposition })) }
}

export function matchScenario(generate, seed, row) {
  const scenario = generate(row.id, seed)
  assert(scenario.caseId === row.id && scenario.fixtureHash === row.fixture && scenario.seed === row.seed,
    'scenario does not match the sealed fixture')
  return scenario
}
