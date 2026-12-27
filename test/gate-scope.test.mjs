// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { selectGateScope, verifyGateRoots } from '../engine/gate-scope.mjs'
import { gateRootKey, planGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-plan.js'
import { minutesView } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { WORK_CONTENT_KEY, workContentDraft } from '../.baselines/einzbern/dist/build/packages/core/src/work-content.js'

const id = kind => kind + ':' + randomBytes(12).toString('hex')
const gate = (name, root, releaseOnly = false) => ({
  name, root, command: ['node', '--version'], covers: ['**'], enabled: true, required: true, releaseOnly,
})

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
}

function sample(t) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'gate-scope-'))
  t.after(() => scratch.remove())
  const projectRoot = realpathSync(scratch.path)
  const libraryId = id('workspace')
  const projectId = id('project')
  const targets = [{ libraryId, projectId: id('project') }]
  const work = [], minutes = [], scopes = [], candidates = []
  function add(names, { checkout = true, isDefault = false } = {}) {
    const root = randomBytes(8).toString('hex')
    const repository = 'example.org/team/' + root
    const projectPath = join(projectRoot, root)
    let head = '0'.repeat(40)
    if (checkout) {
      mkdirSync(projectPath)
      git(projectPath, 'init', '--quiet', '-b', 'candidate')
      git(projectPath, 'remote', 'add', 'origin', 'https://' + repository + '.git')
      git(projectPath, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-q', '--allow-empty', '-m', 'base')
      head = git(projectPath, 'rev-parse', 'HEAD')
    }
    const anchorId = id('work'), epic = id('work'), story = id('work')
    for (const [key, kind, parentId] of [[anchorId, 'Initiative', null], [epic, 'Epic', anchorId], [story, 'Story', epic]])
      work.push({ id: key, projectId, parentId, kind, tombstone: false, extensions: {},
        involvedProjects: { state: 'selected', targets } })
    const source = { id: id('minutes'), projectId, linkedWorkIds: [anchorId], decisions: [{ number: 1, text: 'Authorize this candidate.' }] }
    minutes.push(source)
    const scope = { id: randomBytes(8).toString('hex'), projectId, anchorId, targets,
      sourceRef: source.id + '#D1', default: isDefault, gates: names.map(name => gate(name, root)),
      roots: [{ root, repository, head, branch: 'refs/heads/candidate' }] }
    scopes.push(scope)
    candidates.push({ repository, projectPath })
    return { scope, story, epic, anchorId, source, root, repository, projectPath }
  }
  return { input: { libraryId, work, minutes, scopes, candidates }, projectId, projectRoot, add }
}

test('select by ancestry before resolving a root or digest, then use the native planner on the selected checkout', async t => {
  const { input, projectRoot, add } = sample(t)
  const unused = add(['other:build'], { checkout: false })
  const selected = add(['review:archive'])
  const selection = selectGateScope({ ...input, workIds: [selected.story] })
  assert.equal(selection.id, selected.scope.id)
  assert.deepEqual(selection.subjects[0].ancestorIds, [selected.epic, selected.anchorId])
  assert.deepEqual(selection.gates, selected.scope.gates)
  assert(Object.isFrozen(selection.gates[0].command))
  const roots = await verifyGateRoots(selection, { projectRoot })
  assert.deepEqual(roots, [{ ...selected.scope.roots[0], projectPath: selected.projectPath }])
  const plan = await planGates({ ...selection, projectRoot, base: 'HEAD' })
  assert.deepEqual(plan.roots, [selected.root])
  assert.deepEqual(plan.changed, [{ root: selected.root, files: [] }])
  assert.deepEqual(plan.gates.map(gate => gate.name), ['review:archive'])
  assert(!plan.roots.includes(unused.root))
})

const code = reasonCode => error => error.reasonCode === reasonCode && Boolean(error.details?.remedy)

test('same project and target, unrelated authorizations, renamed IDs and roots, mixed and homogeneous batches', t => {
  for (let trial = 0; trial < 2; trial++) {
    const { input, projectId, add } = sample(t)
    const families = [['stable:check'], ['experimental:check'], ['AC-FACTS', 'AC-MODEL', 'AC-EVAL']]
    const rows = families.map(names => add(names, { checkout: false }))
    for (const [index, row] of rows.entries()) {
      const workIds = [row.anchorId, row.epic, row.story, row.story]
      const implicit = selectGateScope({ ...input, workIds })
      const explicit = selectGateScope({ ...input, projectId, workIds: workIds.toReversed() })
      assert.deepEqual(explicit, implicit)
      assert.deepEqual(implicit.gates.map(g => g.name), families[index])
      assert.deepEqual(implicit.roots.map(r => r.root), [row.root])
      assert.equal(implicit.workIds.length, 3)
      assert.throws(() => selectGateScope({ ...input, workIds, projectId: id('project') }), code('GATES_PROJECT_MISMATCH'))
    }
    assert.throws(() => selectGateScope({ ...input, workIds: rows.map(row => row.story) }), code('GATES_SCOPE_MIXED'))
  }
})

test('no declaration, root or candidate from an unrelated scope needs to be opened', t => {
  const { input, add } = sample(t)
  const other = add(['other:build'], { checkout: false })
  const selected = add(['AC-FACTS', 'AC-MODEL', 'AC-EVAL'], { checkout: false })
  for (const key of ['gates', 'roots'])
    Object.defineProperty(other.scope, key, { get: () => assert.fail('read unrelated ' + key) })
  Object.defineProperty(input.candidates[0], 'projectPath', { get: () => assert.fail('read unrelated path') })
  const selection = selectGateScope({ ...input, workIds: [selected.story] })
  selected.scope.gates[0].command[0] = 'modified'
  input.candidates[1].projectPath = '/'
  assert.equal(selection.gates[0].command[0], 'node')
  assert.equal(selection.roots[0].projectPath, selected.projectPath)
  assert.throws(() => { selection.roots[0].head = '0' }, TypeError)
})

test('ancestry contributes explicit gate names and work covers, and unknown names are never erased', t => {
  const { input, add } = sample(t)
  const row = add(['named', 'covered'], { checkout: false })
  const [named, covered] = row.scope.gates
  named.required = covered.required = false
  covered.covers = [row.anchorId]
  input.work[1].extensions['advisory:gates'] = { required: false, value: ['named'] }
  const select = () => selectGateScope({ ...input, workIds: [row.story] })
  assert.deepEqual(select().subjects[0].gates, ['named'])
  input.work[1].extensions['advisory:gates'].value = ['missing']
  assert.throws(select, code('GATES_SCOPE_GATE_UNKNOWN'))
})

test('missing, ambiguous, stale and unapproved scope facts are actionable refusals', t => {
  const { input, add } = sample(t)
  const row = add(['authorized'], { checkout: false })
  const original = { ...input, workIds: [row.story] }
  const cases = [
    ['GATES_SCOPE_UNAVAILABLE', request => { delete request.scopes }],
    ['GATES_SCOPE_UNAVAILABLE', request => { request.scopes[0].anchorId = id('work') }],
    ['GATES_SCOPE_UNAVAILABLE', request => { request.scopes[0].libraryId = id('workspace') }],
    ['GATES_SCOPE_UNAVAILABLE', request => { request.workIds = [] }],
    ['GATES_SCOPE_AMBIGUOUS', request => { request.scopes.push({ ...request.scopes[0], anchorId: row.epic, id: 'conflict' }) }],
    ['GATES_SCOPE_WORK_INVALID', request => { request.work.splice(1, 1) }],
    ['GATES_SCOPE_WORK_INVALID', request => { request.work[1].parentId = row.story }],
    ['GATES_SCOPE_WORK_INVALID', request => { request.work[0].tombstone = true }],
    ['GATES_SCOPE_WORK_INVALID', request => { request.work.push(request.work[2]) }],
    ['GATES_PROJECT_MISMATCH', request => { request.work[1].projectId = id('project') }],
    ['GATES_SCOPE_TARGET_MISMATCH', request => { delete request.work[1].involvedProjects }],
    ['GATES_SCOPE_TARGET_MISMATCH', request => { request.scopes[0].targets = [] }],
    ['GATES_SCOPE_TARGET_MISMATCH', request => { request.work[0].involvedProjects = { state: 'undecided', targets: [] } }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.minutes = [] }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.minutes[0].projectId = id('project') }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.minutes[0].linkedWorkIds = [row.story] }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.minutes[0].decisions[0].status = 'obsolete' }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.scopes[0].sourceRef = row.source.id + '#D2' }],
    ['GATES_SCOPE_AUTHORITY_INVALID', request => { request.minutes[0].decisions[0].targetProjects = [{ libraryId: input.libraryId, projectId: id('project') }] }],
    ['PROJECT_GATE_CONFIGURATION_UNAVAILABLE', request => { request.scopes[0].gates = [] }],
    ['PROJECT_GATE_CONFIGURATION_UNAVAILABLE', request => { request.scopes[0].gates[0].enabled = false }],
    ['PROJECT_GATE_CONFIGURATION_UNAVAILABLE', request => { request.scopes[0].gates[0].required = false }],
    ['GATES_CONFIG_INVALID', request => { request.scopes[0].gates.push(request.scopes[0].gates[0]) }],
    ['GATES_CONFIG_INVALID', request => { request.scopes[0].gates[0].root = '../arbitrary' }],
    ['GATES_CONFIG_INVALID', request => { request.scopes[0].gates[0].required = 'false' }],
    ['GATES_SCOPE_ROOTS_INVALID', request => { request.scopes[0].roots = [] }],
    ['GATES_SCOPE_ROOTS_INVALID', request => { request.scopes[0].roots[0].head = 'HEAD' }],
    ['GATES_SCOPE_ROOTS_INVALID', request => { request.scopes[0].roots[0].repository = 'example.org/../redirected' }],
    ['GATES_REPOSITORY_MISSING', request => { request.candidates = [] }],
    ['GATES_REPOSITORY_AMBIGUOUS', request => { request.candidates.push({ repository: row.repository, projectPath: '/elsewhere' }) }],
    ['GATES_CANDIDATE_MISMATCH', request => { request.candidates[0].head = '1'.repeat(40) }],
  ]
  for (const [reason, change] of cases) {
    const request = structuredClone(original)
    change(request)
    assert.throws(() => selectGateScope(request), code(reason), String(change))
  }
})

test('ordinary and workless release retain all declarations and historical covers for a formal pair', async t => {
  const { input, add, projectRoot, projectId } = sample(t)
  const stable = add(['placeholder'], { isDefault: true })
  const helper = add(['other:task'])
  const names = ['engine:format-check', 'engine:lint', 'engine:typecheck', 'engine:build', 'engine:test',
    'engine:portal', 'engine:archive', 'engine:no-sibling-dependency', 'engine:offline', 'engine:privacy',
    'engine:links', 'engine:retrieval-eval', 'engine:test-wiring', 'helper:skill-archive', 'engine:release']
  const releaseOnly = ['engine:archive', 'engine:offline', 'helper:skill-archive', 'engine:release']
  const history = Array.from({ length: 16 }, () => id('work'))
  stable.scope.gates = names.map((name, i) => ({
    ...gate(name, name === 'helper:skill-archive' ? helper.root : stable.root, releaseOnly.includes(name)),
    covers: name === 'engine:test' ? ['src/**', ...history] : ['**'], order: i + 1,
  }))
  stable.scope.roots.push(helper.scope.roots[0])
  const ordinary = selectGateScope({ ...input, workIds: [stable.story] })
  const release = selectGateScope({ ...input, projectId, workIds: [], release: true })
  assert.deepEqual(ordinary.gates, stable.scope.gates)
  assert.deepEqual(release.gates, stable.scope.gates)
  assert.deepEqual(release.gates[4].covers.slice(1), history)
  assert.equal((await verifyGateRoots(ordinary, { projectRoot })).length, 2)
  const regularPlan = await planGates({ ...ordinary, projectRoot, base: 'HEAD' })
  const releasePlan = await planGates({ ...release, projectRoot })
  assert.deepEqual(regularPlan.gates.map(g => g.name), names.filter(name => !releaseOnly.includes(name)))
  assert.deepEqual(regularPlan.gates.map(g => g.reason), Array(11).fill('required'))
  assert.deepEqual(releasePlan.gates.map(g => g.name), names)
  assert.equal(regularPlan.declarationsDigest, releasePlan.declarationsDigest)
  assert.equal(regularPlan.roots.length, 2)
  assert.equal(releasePlan.roots.length, 2)
  helper.scope.default = true
  assert.throws(() => selectGateScope({ ...input, workIds: [], release: true }), code('GATES_SCOPE_AMBIGUOUS'))
  input.candidates.pop()
  assert.throws(() => selectGateScope({ ...input, workIds: [stable.story] }), code('GATES_REPOSITORY_MISSING'))
})

test('candidate checks reject a wrong physical tree, branch, commit, remote or unavailable root', async t => {
  const { input, projectRoot, add } = sample(t)
  const row = add(['check'])
  const other = add(['unrelated'])
  const request = { ...input, workIds: [row.story] }
  const verify = selection => verifyGateRoots(selection, { projectRoot })
  const original = selectGateScope(request)
  const candidate = input.candidates[0]
  git(other.projectPath, 'remote', 'set-url', 'origin', 'https://' + row.repository)
  candidate.projectPath = other.projectPath
  await assert.rejects(verify(selectGateScope(request)), code('GATES_REPOSITORY_MISMATCH'))
  candidate.projectPath = row.projectPath
  row.scope.roots[0].head = 'f'.repeat(40)
  await assert.rejects(verify(selectGateScope(request)), code('GATES_CANDIDATE_MISMATCH'))
  git(row.projectPath, 'branch', '-m', 'changed')
  await assert.rejects(verify(original), code('GATES_CANDIDATE_MISMATCH'))
  git(row.projectPath, 'remote', 'set-url', 'origin', 'https://example.org/team/incorrect')
  await assert.rejects(verify(original), code('GATES_REPOSITORY_MISMATCH'))
  await assert.rejects(verifyGateRoots(original, { projectRoot: other.projectPath }), code('GATES_ROOT_INVALID'))
})

test('a complete typed decision source binds an ancestor only while the native minutes view keeps it valid', t => {
  const { input, add } = sample(t)
  const row = add(['bound'], { checkout: false })
  const source = { ...row.source, linkedWorkIds: [], decisions: ['Authorized.'], recordedAt: '2026-01-01T00:00:00Z' }
  const state = { minutes: [source], conferenceMinutes: [], conferences: [] }
  const select = () => selectGateScope({ ...input, minutes: minutesView(state), workIds: [row.story] })
  assert.throws(select, code('GATES_SCOPE_AUTHORITY_INVALID'))
  const typed = workContentDraft('Initiative')
  typed.sources.push({ id: 'AUTH', kind: 'decision', locator: row.scope.sourceRef,
    extraction: 'complete', version: '1', text: source.decisions[0] })
  input.work[0].extensions[WORK_CONTENT_KEY] = { required: false, value: typed }
  assert.equal(select().sourceRef, row.scope.sourceRef)
  state.minutes.push({ ...source, id: id('minutes'), recordedAt: '2026-01-02T00:00:00Z',
    decisions: ['Withdraw.'], declarations: { supersedes: [], coexists: [], withdraws: [row.scope.sourceRef] } })
  assert.throws(select, code('GATES_SCOPE_AUTHORITY_INVALID'))
})

test('repository-bound root checks its canonical remote and the isolated registry entry used by the native planner', async t => {
  const { input, projectRoot, projectId, add } = sample(t)
  const row = add(['bound'])
  const deviceHome = join(projectRoot, 'device')
  mkdirSync(deviceHome)
  const entry = { projectPath: '../' + row.root, projectId, gitRemote: row.repository, libraryPath: '../library',
    libraryId: input.libraryId, cloudHosted: false, registeredAt: '2026-01-01T00:00:00Z' }
  const registry = entries => writeFileSync(join(deviceHome, 'registry.json'),
    JSON.stringify({ schemaVersion: 'einzbern.registry.v2', entries }))
  registry([entry])
  const bound = { ...row.scope.gates[0], repository: row.repository, root: '.' }
  row.scope.gates = [bound]
  row.scope.roots[0].root = gateRootKey(bound)
  const selected = selectGateScope({ ...input, workIds: [row.story] })
  const options = { projectRoot, deviceHome }
  assert.equal((await verifyGateRoots(selected, options))[0].projectPath, row.projectPath)
  const plan = await planGates({ ...selected, ...options, base: 'HEAD' })
  assert.deepEqual(plan.roots, [gateRootKey(bound)])
  registry([{ ...entry, projectId: id('project') }])
  await assert.rejects(verifyGateRoots(selected, options), code('GATES_REPOSITORY_MISSING'))
  row.scope.roots[0].repository = 'example.org/team/unrelated'
  assert.throws(() => selectGateScope({ ...input, workIds: [row.story] }), code('GATES_SCOPE_ROOTS_INVALID'))
})

test('an alias cannot redirect a legacy gate to another checkout', async t => {
  const { input, projectRoot, add } = sample(t)
  const row = add(['check'])
  const selection = selectGateScope({ ...input, workIds: [row.story] })
  renameSync(row.projectPath, row.projectPath + '-moved')
  symlinkSync(row.projectPath + '-moved', row.projectPath, 'dir')
  await assert.rejects(verifyGateRoots(selection, { projectRoot }), code('GATES_REPOSITORY_MISMATCH'))
})

test('inherited Git variables cannot substitute a remote from another checkout', async t => {
  const { input, projectRoot, add } = sample(t)
  const row = add(['check'])
  const sibling = add(['other'])
  const selection = selectGateScope({ ...input, workIds: [row.story] })
  git(row.projectPath, 'remote', 'set-url', 'origin', 'https://example.org/team/incorrect')
  git(sibling.projectPath, 'remote', 'set-url', 'origin', 'https://' + row.repository)
  const environment = process.env
  try {
    process.env = { ...environment, GIT_DIR: join(sibling.projectPath, '.git'), GIT_WORK_TREE: row.projectPath }
    await assert.rejects(verifyGateRoots(selection, { projectRoot }), code('GATES_REPOSITORY_MISMATCH'))
  } finally {
    process.env = environment
  }
})
