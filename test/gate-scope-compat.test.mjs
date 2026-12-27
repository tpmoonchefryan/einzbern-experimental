// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { gateFixture, dataChecks } from '../eval/gate-scope-fixtures.mjs'
import { selectGateScope, verifyGateRoots } from '../engine/gate-scope.mjs'
import { gateDeclarationsDigest, planGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-plan.js'
import { gateTreeState, latestGateRun, runGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-run.js'

const mapPath = process.env.GATE_MAP_FILE
const gateMap = mapPath && JSON.parse(readFileSync(mapPath, 'utf8'))
const names = gates => gates.map(g => g.name)
const plan = (selection, fixture) => planGates({ ...selection, projectRoot: fixture.projectRoot,
  deviceHome: fixture.deviceHome, base: 'HEAD' })

if (gateMap) test('sealed planning results distinguish target absence from root and project failures', () => {
  const { cases } = JSON.parse(readFileSync(join(dirname(mapPath), 'plans.json'), 'utf8'))
  const missing = Object.values(cases).filter(row => row.libraryCode === 'GATES_ROOT_INVALID')
  assert.equal(missing.length, 3)
  assert.equal(cases.x5.libraryCode, 'GATES_PROJECT_UNKNOWN')
  for (const row of [...missing, cases.stable, cases.x5]) {
    assert.equal(row.overallOk, false)
    assert.equal(row.targets[0].reasonCode, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  }
  assert.equal(cases.stable.changedCount, 0)
  assert.equal(cases.package.evidenceOnly, true)
  for (const row of [cases.stable, cases.full]) {
    assert.equal(row.declarationsDigest, gateMap.currentEngineDeclarationsDigest)
    assert.deepEqual(names(row.selected), names(gateMap.nativeDeclarationsBeforeByOrder.filter(g => row.release || !g.releaseOnly)))
  }
})

test('old planner requires both roots even when the second has release-only gates', async t => {
  const fixture = gateFixture(t, 'stable', { gateMap })
  const { input, paths, scope } = fixture
  for (const path of paths) {
    renameSync(path, path + '-absent')
    try {
      await assert.rejects(plan({ ...input, gates: scope.gates }, fixture), { reasonCode: 'GATES_ROOT_INVALID' })
    } finally {
      renameSync(path + '-absent', path)
    }
  }
})

test('stable ordinary and release sets survive selection and rollback', async t => {
  const fixture = gateFixture(t, 'stable', { gateMap })
  const { input, scope } = fixture
  const original = structuredClone(scope.gates)
  const digest = gateDeclarationsDigest(original)
  if (gateMap) {
    assert.equal(digest, gateMap.currentEngineDeclarationsDigest)
    assert.equal(new Set(original.flatMap(g => g.covers.filter(x => x.startsWith('work:')))).size, 16)
    const migrated = original.map(g => ({ ...g,
      ...gateMap.staticChecks.find(row => row.name === g.name).candidateDeltaForIsolatedStableScope }))
    assert.equal(gateDeclarationsDigest(migrated), gateMap.prospectiveDigestOffline)
    assert.notEqual(gateDeclarationsDigest(migrated), digest)
    scope.gates = migrated
    assert.throws(() => selectGateScope(input), { reasonCode: 'GATES_SCOPE_ROOTS_INVALID' })
    scope.gates = structuredClone(original)
    t.diagnostic(JSON.stringify({ before: digest, offline: gateDeclarationsDigest(migrated),
      restored: gateDeclarationsDigest(scope.gates) }))
  }
  for (const release of [false, true]) {
    const selected = selectGateScope({ ...input, release, workIds: release ? [] : input.workIds })
    assert.deepEqual(selected.gates, original)
    await verifyGateRoots(selected, fixture)
    const result = await plan(selected, fixture)
    assert.equal(result.declarationsDigest, digest)
    assert.deepEqual(names(result.gates), names(original.filter(g => release || !g.releaseOnly)))
    assert.equal(result.gates.length, release ? 15 : 11)
    assert(result.gates.every(g => g.required && g.reason === (release ? 'release' : 'required')))
    if (!release) assert(result.changed.every(row => !row.files.length))
    t.diagnostic(JSON.stringify({ release, planned: names(result.gates), executed: 0 }))
  }
})

test('experimental needs both candidates and rejects a swapped checkout or a duplicate registration', async t => {
  const fixture = gateFixture(t, 'experimental')
  const { input, scope } = fixture
  const [a, b] = input.candidates
  assert.throws(() => selectGateScope({ ...input, candidates: [a] }), { reasonCode: 'GATES_REPOSITORY_MISSING' })
  assert.throws(() => selectGateScope({ ...input, candidates: [a, b, { ...b, projectPath: a.projectPath }] }),
    { reasonCode: 'GATES_REPOSITORY_AMBIGUOUS' })
  const swapped = selectGateScope({ ...input, candidates: [a, { ...b, projectPath: a.projectPath }] })
  await assert.rejects(verifyGateRoots(swapped, fixture), { reasonCode: 'GATES_REPOSITORY_MISMATCH' })
  const selection = selectGateScope(input)
  await verifyGateRoots(selection, fixture)
  const result = await plan(selection, fixture)
  assert.deepEqual(names(result.gates), names(scope.gates))
  assert.equal(result.roots.length, 2)
  const [engine, helper] = scope.roots
  await assert.rejects(plan({ ...selection, baseByRoot: { [engine.root]: helper.head } }, fixture),
    { reasonCode: 'GATES_BASE_INVALID' })
  const { run } = await runGates(result, { libraryId: input.libraryId, projectId: input.projectId,
    deviceHome: fixture.deviceHome, at: new Date().toISOString() })
  assert.deepEqual(names(run.gates), names(scope.gates))
  assert.deepEqual(run.reds, [])
  t.diagnostic(JSON.stringify({ synthetic: true, experimental: names(run.gates) }))
  assert.notDeepEqual(scope.gates[0].command, input.scopes[0].gates[0].command)
})

test('data selects only approved shard checks, fails closed on missing declaration or source', async t => {
  const fixture = gateFixture(t, 'data')
  const { input, scope } = fixture
  await assert.rejects(plan({ ...input, gates: input.scopes[0].gates }, fixture), { reasonCode: 'GATES_ROOT_INVALID' })
  const selection = selectGateScope(input)
  await verifyGateRoots(selection, fixture)
  assert.deepEqual(names((await plan(selection, fixture)).gates), dataChecks)
  assert.throws(() => selectGateScope({ ...input, minutes: [] }), { reasonCode: 'GATES_SCOPE_AUTHORITY_INVALID' })
  scope.gates = []
  assert.throws(() => selectGateScope(input), { reasonCode: 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE' })
})

test('native lookup excludes plan-only, evidence-only, changed tree, changed command and corrupt record', async t => {
  const fixture = gateFixture(t, 'data')
  const { input, deviceHome, projectRoot, paths, scope } = fixture
  const selection = selectGateScope(input)
  await verifyGateRoots(selection, fixture)
  const result = await plan(selection, fixture)
  const options = { libraryId: input.libraryId, projectId: input.projectId, deviceHome }
  const lookup = async () => latestGateRun({ ...options, workIds: input.workIds,
    declarationsDigest: gateDeclarationsDigest(scope.gates),
    treeDigest: (await gateTreeState(projectRoot, result.roots, options)).treeDigest })
  assert.equal(await lookup(), null)
  const evidence = await runGates({ ...result, evidenceOnly: true }, { ...options, at: new Date().toISOString() })
  assert.equal(evidence.run.evidenceOnly, true)
  assert.deepEqual(evidence.run.reds, [])
  assert.equal(await lookup(), null)
  const { run, recordPath } = await runGates(result, { ...options, at: new Date().toISOString() })
  assert.deepEqual(run.reds, [])
  assert.deepEqual(names(run.gates), dataChecks)
  assert.equal((await lookup()).runId, run.runId)
  scope.gates[0].command.push('changed')
  assert.equal(await lookup(), null)
  scope.gates[0].command.pop()
  const file = join(paths[0], 'sample.json')
  const before = readFileSync(file)
  writeFileSync(file, '{}')
  assert.equal(await lookup(), null)
  writeFileSync(file, before)
  assert.equal((await lookup()).runId, run.runId)
  writeFileSync(recordPath, '{')
  assert.equal(await lookup(), null)
  t.diagnostic(JSON.stringify({ synthetic: true, evidenceOnly: evidence.run.gates.length, ordinary: run.gates.length }))
})
