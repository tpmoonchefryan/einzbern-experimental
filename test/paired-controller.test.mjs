// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { pairedController, auditPairedController } from '../eval/paired-controller.mjs'
import { allocationObservation, streamObservation } from '../eval/controller-observation.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const runId = 'development-only'
const arms = ['A', 'B', 'C', 'D']
function fixture(n = 23) {
  const scenarios = Array.from({ length:n }, (_, caseId) => ({
    caseId, seed:1000 + caseId, fixtureHash:digest(['plan', caseId]), clusterId:'cluster-' + Math.floor(caseId / 2),
  }))
  const schedule = { runId, masterSeed:20270104, queueCursor:n, scenarios:[...scenarios].reverse() }
  const registrations = scenarios.map(scenario => ({ runId, ...scenario,
    arms:Object.fromEntries(arms.map((arm, j) => [arm, {
      passed:(scenario.caseId + j) % (j + 2) === 0, violations:[],
    }])) }))
  const rows = schedule.scenarios.map(s => ({ type:'plan', case:s.caseId, fixture:s.fixtureHash, seed:s.seed }))
  const trial = { runId, rows }
  function finish({ caseId, arms:outcomes }) {
    for (const arm of caseId % 2 ? 'CDAB' : 'BADC') {
      if (arm !== 'A') rows.push({ type:'request', case:caseId, arm, slot:'R',
        route:{ B:'baseline', C:'native', D:'model' }[arm], trace:digest([caseId, arm]), head:digest(0), ms:1 })
      rows.push({ type:'end', case:caseId, arm, ...outcomes[arm], rework:0, tokens:10,
        evidence:digest(['end', caseId, arm]) })
    }
  }
  return { schedule, registrations, trial, finish }
}

function command(mode, input, exitCode = 0) {
  const result = spawnSync(process.execPath, ['eval/paired-controller.mjs', mode], {
    cwd:new URL('../', import.meta.url), input:JSON.stringify(input), encoding:'utf8',
  })
  assert.equal(result.status, exitCode, result.stderr)
  return JSON.parse(result.stdout)
}

test('fourth-end order, cleanup order and numeric case order may all differ', async () => {
  const { schedule, registrations, trial, finish } = fixture()
  const slow = Promise.withResolvers(), order = [], controller = pairedController(schedule)
  async function complete(entry, cleanup) {
    finish(entry)
    await cleanup
    controller.register(entry)
    order.push(entry.caseId)
  }
  const lagged = complete(registrations[0], slow.promise)
  await Promise.all(registrations.slice(1).reverse().map(r => complete(r)))
  assert.throws(() => controller.finalize(), /missing registration/)
  assert.deepEqual(controller.snapshot().state.completed.map(r => r.caseId), registrations.slice(1).map(r => r.caseId))
  slow.resolve()
  await lagged
  assert.equal(order.at(-1), 0)
  assert.equal(trial.rows.find(row => row.type === 'end').case, 0)
  const report = controller.finalize()
  const reference = pairedController(schedule)
  registrations.forEach(reference.register)
  assert.deepEqual(report, reference.finalize())
  assert.equal(report.order, 'case-id-ascending')
  assert.equal(report.pairedStatistics.completePairedCases, 23)
  assert.equal(report.pairedStatistics.clusterCount, 12)
  const audit = await auditPairedController(schedule, trial, report)
  assert.deepEqual(audit.verified, report)
  assert(audit.trialSummary.complete && audit.trialSummary.noRecordedViolations)
})

test('sparse checkpoint survives separate controller and auditor processes and preserves a hard failure', () => {
  const { schedule, registrations, trial, finish } = fixture()
  registrations[6].arms.D = { passed:false, violations:['obsolete'] }
  registrations.forEach(finish)
  const checkpoint = command('checkpoint', { schedule, registrations:registrations.filter(r => r.caseId % 2) })
  const report = command('finalize', { schedule, checkpoint, registrations:registrations.filter(r => !(r.caseId % 2)) })
  const uninterrupted = pairedController(schedule)
  registrations.forEach(uninterrupted.register)
  assert.deepEqual(report, uninterrupted.finalize())
  const result = command('audit', { schedule, trial, report }, 2)
  assert.deepEqual(result.verified, report)
  assert.equal(report.pairedStatistics.perArm.D.violationCases, 1)
  assert.equal(result.trialSummary.noRecordedViolations, false)
})

test('restore verifies digest, order, binding, distinct IDs and complete coverage', () => {
  const { schedule, registrations } = fixture(4)
  const controller = pairedController(schedule)
  controller.register(registrations[3])
  controller.register(registrations[1])
  const checkpoint = controller.snapshot()
  const restore = pairedController(schedule, checkpoint)
  assert.deepEqual(restore.snapshot(), checkpoint)
  assert.throws(() => restore.register(registrations[1]), /duplicate registration/)
  assert.throws(() => restore.finalize(), /missing registration/)
  for (const change of [{ runId:'other' }, { masterSeed:5 }])
    assert.throws(() => pairedController({ ...schedule, ...change }, checkpoint), /checkpoint binding/)
  const altered = structuredClone(schedule)
  altered.scenarios[0].clusterId = 'unrelated'
  assert.throws(() => pairedController(altered, checkpoint), /checkpoint binding/)
  const changed = structuredClone(checkpoint)
  changed.state.completed.reverse()
  assert.throws(() => pairedController(schedule, changed), /digest mismatch/)
  changed.sha256 = digest(changed.state)
  assert.throws(() => pairedController(schedule, changed), /noncanonical checkpoint/)
  changed.state.completed[1] = changed.state.completed[0]
  changed.sha256 = digest(changed.state)
  assert.throws(() => pairedController(schedule, changed), /duplicate registration/)
  registrations[1].arms.A.passed = true
  checkpoint.state.completed[0].arms.A.passed = true
  assert.equal(controller.snapshot().state.completed[0].arms.A.passed, false)
  assert.equal(restore.snapshot().state.completed[0].arms.A.passed, false)
})

test('wrong schedule, unbound registrations and incomplete outcomes cannot enter the estimator', () => {
  const { schedule, registrations:[entry] } = fixture(3)
  const [a, b] = schedule.scenarios
  for (const scenarios of [[], [a,b], [a,b,b], [a,b,{ ...a, caseId:3 }], [a,b,{ ...a, caseId:0, clusterId:'' }]])
    assert.throws(() => pairedController({ ...schedule, scenarios }))
  const controller = pairedController(schedule)
  for (const change of [{ runId:'other' }, { caseId:9 }, { clusterId:'other' },
    { fixtureHash:digest('other') }, { seed:42 }, { arms:{ A:entry.arms.A } },
    { arms:{ ...entry.arms, A:{ ...entry.arms.A, case:1, arm:'A' } } },
    { arms:{ ...entry.arms, B:{ ...entry.arms.B, case:0, arm:'C' } } },
    { arms:{ ...entry.arms, D:{ passed:false, violations:['unknown'] } } },
    { arms:{ ...entry.arms, E:entry.arms.A } }, { arms:{ ...entry.arms, A:{ passed:true, violations:['obsolete'] } } },
    { arms:{ ...entry.arms, D:{ passed:1, violations:[] } } }])
    assert.throws(() => controller.register({ ...entry, ...change }))
  assert.equal(controller.snapshot().state.completed.length, 0)
})

test('ledger replay rejects missing or duplicate records, unsupported proof, changed plans and report tampering', async () => {
  const { schedule, registrations, trial, finish } = fixture(4)
  const controller = pairedController(schedule)
  registrations.forEach(r => { finish(r); controller.register(r) })
  const report = controller.finalize()
  const audit = (rows, expected = report) => auditPairedController(schedule, { runId, rows }, expected)
  const { rows } = trial
  await assert.rejects(auditPairedController(schedule, { ...trial, runId:'other' }, report), /unbound trial/)
  await assert.rejects(audit(rows.filter(r => r.case !== 1)), /incomplete trial/)
  await assert.rejects(audit(rows.slice(0, -1)), /incomplete trial/)
  await assert.rejects(audit(rows.filter(r => r.type !== 'request' || r.arm !== 'D')), /incomplete trial/)
  await assert.rejects(audit([...rows, rows.at(-1)]), /duplicate result/)
  await assert.rejects(audit([rows[0], ...rows]))
  for (const change of [{ seed:0 }, { fixture:digest('other') }])
    await assert.rejects(audit([{ ...rows[0], ...change }, ...rows.slice(1)]), /unbound trial plan/)
  const changed = structuredClone(report)
  changed.pairedStatistics.contrasts.D_minus_B.ci95[0] += 0.0001
  await assert.rejects(audit(rows, changed), /differs from trial/)
  for (const change of [{ order:'arrival' }, { registrationSha256:digest('different') }, { schemaVersion:'legacy' }])
    await assert.rejects(audit(rows, { ...report, ...change }), /differs from trial/)
  // Swap all arm outcomes inside one cluster. Even identical paired statistics
  // must not conceal a discrepancy between controller registration and ledger.
  const swapped = rows.map(r => r.type === 'end' && r.case < 2 ?
    { ...r, ...registrations[1 - r.case].arms[r.arm] } : r)
  await assert.rejects(audit(swapped), /differs from trial/)
})

test('lost stream, failed listing and absence on a complete platform list stay separate', () => {
  const binding = { endpoint:'dev', boot:'ephemeral' }
  const at = second => new Date(Date.UTC(2026, 0, 1, 1, 0, second)).toISOString()
  const seen = { source:'platform-list', success:true, complete:true, utc:at(0), instances:[binding] }
  const failed = { ...seen, utc:at(1), success:false, instances:[] }
  const partial = { ...seen, utc:at(2), complete:false, instances:[] }
  const gone = { ...seen, utc:at(3), instances:[] }
  assert.equal(streamObservation({ connected:false, received:at(1) }, Date.parse(at(2)), 2000).online, false)
  const observe = samples => allocationObservation(samples, binding)
  assert.equal(observe([seen, failed, partial]).disappearanceBounded, false)
  assert.equal(observe([gone]).disappearanceBounded, false)
  assert.deepEqual(observe([seen, failed, partial, gone]), {
    lastPresent:at(0), firstAbsent:at(3), unverified:2, disappearanceBounded:true, endedAt:null, cause:'unknown',
  })
  assert.throws(() => observe([seen, { ...gone, source:'stream' }]))
  assert.throws(() => observe([seen, { ...gone, instances:[{ ...binding, boot:'other' }] }]))
  assert.throws(() => observe([seen, gone, { ...seen, utc:at(4) }]))
  assert.throws(() => observe([gone, seen]))
})
