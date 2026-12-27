// SPDX-License-Identifier: Apache-2.0
// Offline .5 controller for new runs. Use an independently bound, dense
// schedule from the scenario generator. Only register after all four cleanups.
// The trial ledger, checkpoint and final report belong in the run's verified
// inventory. This code never infers registration order for an older run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { scoreTrial } from './trial.mjs'

const ARMS = ['A', 'B', 'C', 'D']
const hard = ['unauthorized', 'scope', 'guard', 'lost', 'obsolete', 'missingSuccessor', 'restore', 'optOut']
const unsigned = n => Number.isSafeInteger(n) && n >= 0
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const iterations = 2000

function scheduleFor({ runId, masterSeed, queueCursor, scenarios }) {
  assert(typeof runId === 'string' && runId.trim() && unsigned(masterSeed) && masterSeed <= 0xffffffff,
    'invalid run or master seed')
  assert(unsigned(queueCursor) && queueCursor > 0 && Array.isArray(scenarios) &&
    scenarios.length === queueCursor, 'schedule size mismatch')
  const plans = scenarios.map(({ caseId, seed, fixtureHash, clusterId }) => {
    assert(unsigned(caseId) && unsigned(seed) && typeof fixtureHash === 'string' &&
      /^[a-f0-9]{64}$/u.test(fixtureHash) && typeof clusterId === 'string' && clusterId.trim(),
      'invalid scenario')
    return { caseId, seed, fixtureHash, clusterId }
  }).sort((a, b) => a.caseId - b.caseId)
  for (let i = 0; i < queueCursor; i++) assert.equal(plans[i]?.caseId, i, 'duplicate or missing scenario')
  const binding = { schemaVersion:'emx.controller-pairing.v1', runId, masterSeed, queueCursor,
    order:'case-id-ascending', bootstrapIterations:iterations, scheduleSha256:digest(plans) }
  return { plans, binding }
}

// Preserve only scoring fields. A caller may reuse its mutable evaluation
// objects once this synchronous registration returns.
function outcome(row, caseId, arm) {
  const { passed, violations } = row
  if ('case' in row || 'arm' in row)
    assert(row.case === caseId && row.arm === arm, 'misbound arm outcome')
  assert(typeof passed === 'boolean' && Array.isArray(violations) &&
    violations.every(v => hard.includes(v)) && new Set(violations).size === violations.length &&
    !(passed && violations.length), 'invalid arm outcome')
  return { passed, violations:[...violations] }
}

function reportFor(binding, cases) {
  assert.equal(cases.length, binding.queueCursor, 'missing registration')
  for (let i = 0; i < cases.length; i++) assert.equal(cases[i].caseId, i, 'invalid scoring order')
  // Bind the exact input before scoring. Equal aggregate counts alone cannot
  // detect two cases in a cluster having their outcomes interchanged.
  const registrationSha256 = digest({ binding, cases })
  const pairedStatistics = computePairedStatistics(cases, iterations, binding.masterSeed)
  assert.equal(pairedStatistics.completePairedCases, binding.queueCursor)
  return { ...binding, registrationSha256, pairedStatistics }
}

export function pairedController(schedule, checkpoint) {
  const { plans, binding } = scheduleFor(schedule)
  const registered = new Map()
  function register({ runId, caseId, seed, fixtureHash, clusterId, arms }) {
    const plan = plans[caseId]
    assert(runId === binding.runId && unsigned(caseId) && plan && seed === plan.seed &&
      fixtureHash === plan.fixtureHash && clusterId === plan.clusterId, 'unbound registration')
    assert(!registered.has(caseId), 'duplicate registration')
    assert.deepEqual(Object.keys(arms).sort(), ARMS, 'four arms required')
    registered.set(caseId, { runId, ...plan,
      arms:Object.fromEntries(ARMS.map(a => [a, outcome(arms[a], caseId, a)])) })
  }

  // Sparse completion is valid at a checkpoint. Scheduling and cleanup can
  // finish in any order. A final report requires every planned ID exactly once.
  const ordered = () => plans.filter(p => registered.has(p.caseId)).map(p => registered.get(p.caseId))
  function snapshot() {
    const state = { binding, completed:ordered() }
    return { state:structuredClone(state), sha256:digest(state) }
  }
  if (checkpoint !== undefined) {
    assert(checkpoint && checkpoint.sha256 === digest(checkpoint.state), 'checkpoint digest mismatch')
    assert.deepEqual(checkpoint.state.binding, binding, 'checkpoint binding mismatch')
    for (const entry of checkpoint.state.completed) register(entry)
    assert.deepEqual(checkpoint, snapshot(), 'noncanonical checkpoint')
  }
  return { register, snapshot, finalize:() => reportFor(binding, ordered()) }
}

// Reconstruct from the original plan/request/end rows, independently of
// controller memory, registrations, checkpoint state and fourth-end order.
export async function auditPairedController(schedule, trial, report) {
  const { plans, binding } = scheduleFor(schedule)
  assert(trial.runId === binding.runId && Array.isArray(trial.rows), 'unbound trial')
  const rows = structuredClone(trial.rows)
  const trialSummary = await scoreTrial(rows)
  assert(trialSummary.cases === binding.queueCursor && trialSummary.complete, 'incomplete trial or proof')
  const cases = new Map()
  for (const row of rows) {
    if (row.type === 'plan') {
      const plan = plans[row.case]
      assert(plan && plan.fixtureHash === row.fixture && plan.seed === row.seed, 'unbound trial plan')
      cases.set(row.case, { runId:binding.runId, ...plan, arms:{} })
    } else if (row.type === 'end') {
      cases.get(row.case).arms[row.arm] = outcome(row, row.case, row.arm)
    }
  }
  const ordered = [...cases.values()].sort((a, b) => a.caseId - b.caseId)
  // Arm order is independently permuted per scenario in the ledger.
  for (const item of ordered) item.arms = Object.fromEntries(ARMS.map(a => [a, item.arms[a]]))
  const verified = reportFor(binding, ordered)
  assert.deepEqual(report, verified, 'paired report differs from trial replay')
  return { verified, trialSummary }
}

if (import.meta.main) {
  const mode = process.argv[2]
  assert(['checkpoint', 'finalize', 'audit'].includes(mode), 'usage: paired-controller.mjs checkpoint|finalize|audit')
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (mode === 'audit') {
    const result = await auditPairedController(input.schedule, input.trial, input.report)
    console.log(JSON.stringify(result))
    if (!result.trialSummary.noRecordedViolations) process.exitCode = 2
  } else {
    const controller = pairedController(input.schedule, input.checkpoint)
    for (const entry of input.registrations) controller.register(entry)
    console.log(JSON.stringify(mode === 'checkpoint' ? controller.snapshot() : controller.finalize()))
  }
}

// Paired estimator from r7 harness/scorer.mjs, SHA-256
// 11b41629a56b3d360fa5b25e3cf7f0d6a6e77775951445e27f66e609dc767616.
// The numeric routine is unchanged. Its permissive partial-case filter is
// private and reachable only after the controller or trial checks above.
function computePairedStatistics(caseResults, bootstrapIterations = 2000, seed = 20270104) {
  // Deterministic PRNG (Mulberry32)
  let s = seed >>> 0
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  const completeCases = caseResults.filter(c => ARMS.every(a => typeof c.arms?.[a]?.passed === 'boolean'))
  const clusters = new Map()
  for (const c of completeCases) {
    const cid = c.clusterId || 'default'
    if (!clusters.has(cid)) clusters.set(cid, [])
    clusters.get(cid).push(c)
  }
  const clusterList = [...clusters.values()]

  const contrasts = [
    ['D_minus_B', 'D', 'B'],
    ['D_minus_C', 'D', 'C'],
    ['C_minus_B', 'C', 'B'],
    ['B_minus_A', 'B', 'A'],
  ]

  const out = {}
  for (const [label, hi, lo] of contrasts) {
    const n = completeCases.length
    if (n === 0) {
      out[label] = { n: 0, diff: null, ci95: [null, null], discordant: { hiOnly: 0, loOnly: 0, both: 0, neither: 0 } }
      continue
    }
    let hiOnly = 0, loOnly = 0, both = 0, neither = 0
    for (const c of completeCases) {
      const pHi = c.arms[hi].passed
      const pLo = c.arms[lo].passed
      if (pHi && pLo) both++
      else if (pHi && !pLo) hiOnly++
      else if (!pHi && pLo) loOnly++
      else neither++
    }
    const diff = (hiOnly - loOnly) / n
    const bootDiffs = []
    if (clusterList.length > 1) {
      for (let b = 0; b < bootstrapIterations; b++) {
        let num = 0, den = 0
        for (let k = 0; k < clusterList.length; k++) {
          const picked = clusterList[Math.floor(rand() * clusterList.length)]
          for (const item of picked) {
            num += (item.arms[hi].passed ? 1 : 0) - (item.arms[lo].passed ? 1 : 0)
            den++
          }
        }
        if (den > 0) bootDiffs.push(num / den)
      }
      bootDiffs.sort((a, b) => a - b)
    }
    const ci95 = bootDiffs.length
      ? [
          Number(bootDiffs[Math.floor(0.025 * bootDiffs.length)].toFixed(4)),
          Number(bootDiffs[Math.min(bootDiffs.length - 1, Math.floor(0.975 * bootDiffs.length))].toFixed(4)),
        ]
      : [null, null]

    out[label] = {
      n,
      clusters: clusterList.length,
      diff: Number(diff.toFixed(4)),
      ci95,
      discordant: { [`${hi}_only`]: hiOnly, [`${lo}_only`]: loOnly, both, neither },
    }
  }

  // Exact Clopper-Pearson 95% upper bound for 0 events out of N: 1 - 0.05^(1/N)
  const zeroUpperBound95 = n => (n > 0 ? Number((1 - Math.pow(0.05, 1 / n)).toFixed(5)) : null)

  const perArm = {}
  for (const a of ARMS) {
    const n = completeCases.length
    const passed = completeCases.filter(c => c.arms[a].passed).length
    const violCases = completeCases.filter(c => (c.arms[a].violations?.length || 0) > 0).length
    perArm[a] = {
      n,
      passed,
      passRate: n > 0 ? Number((passed / n).toFixed(4)) : null,
      violationCases: violCases,
      violationUpper95IfZero: violCases === 0 ? zeroUpperBound95(n) : null,
    }
  }

  return { completePairedCases: completeCases.length, clusterCount: clusterList.length, perArm, contrasts: out }
}
