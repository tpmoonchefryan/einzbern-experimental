// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { planGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-plan.js'
import { runGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-run.js'
import { selectGateScope, verifyGateRoots } from '../engine/gate-scope.mjs'
import { gateFixture } from '../eval/gate-scope-fixtures.mjs'

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
}

// Both branches start on the same commit. Only the linked worktree has the
// selected branch. The two repositories share one involved project.
function pair(t) {
  const { input, scope, projectRoot, deviceHome } = gateFixture(t, 'experimental')
  const [target] = scope.targets
  const candidates = []
  mkdirSync(join(projectRoot, 'Product Team'))
  for (const [i, entry] of input.candidates.entries()) {
    const previous = entry.projectPath
    const root = 'Product Team/' + scope.roots[i].root
    const projectPath = join(projectRoot, root)
    git(previous, 'branch', '-m', 'previous')
    git(previous, 'worktree', 'add', '-q', '-b', 'candidate', projectPath)
    candidates.push({ ...target, ...entry }, { ...target, ...entry, projectPath })
    scope.gates[i].root = root
    Object.assign(scope.roots[i], target, { root, clean: true })
  }
  input.candidates = candidates
  const select = (entries = candidates) => selectGateScope({ ...input, candidates: entries })
  const verify = (selection, entries = candidates) => verifyGateRoots(selection, { projectRoot, candidates: entries })
  return { input, scope, projectRoot, deviceHome, target, candidates, select, verify }
}

const code = reasonCode => error => error.reasonCode === reasonCode && Boolean(error.details?.remedy)

test('pinned source and target use the same registered checkout regardless of inventory order', async t => {
  const { input, scope, projectRoot, deviceHome, target, candidates, select, verify } = pair(t)
  const [oldEngine, engine, oldHelper, helper] = candidates
  for (const previous of [oldEngine, oldHelper]) writeFileSync(join(previous.projectPath, 'sample.json'), '{}')
  const selected = select()
  assert.deepEqual(selected, select(candidates.toReversed()))
  assert.deepEqual(selected.roots.map(row => row.projectPath), [engine.projectPath, helper.projectPath])
  assert.deepEqual(await verify(selected, candidates.toReversed()), selected.roots)
  const plan = await planGates({ ...selected, projectRoot, deviceHome, base: 'HEAD' })
  const { run } = await runGates(plan, { libraryId: input.libraryId, projectId: input.projectId,
    deviceHome, at: new Date().toISOString() })
  assert.deepEqual(run.gates.map(row => row.name), scope.gates.map(row => row.name))
  assert.deepEqual(run.reds, [])
  scope.gates = [{ ...scope.gates[0], root: '.' }]
  scope.roots = [{ ...scope.roots[0], root: '.' }]
  const involved = { ...select(), ...target }
  const checkTarget = root => verifyGateRoots(involved, { projectRoot: root, candidates })
  assert.deepEqual(await checkTarget(engine.projectPath), [{ ...selected.roots[0], root: '.' }])
  await assert.rejects(checkTarget(oldEngine.projectPath), code('GATES_REPOSITORY_MISMATCH'))
  const alias = join(projectRoot, 'alias')
  symlinkSync(engine.projectPath, alias, 'dir')
  await assert.rejects(checkTarget(alias), code('GATES_ROOT_INVALID'))
})

test('a pin requires the involved project, complete immutable identity and matching device registrations', async t => {
  const { input, scope, candidates, select, verify } = pair(t)
  const [oldEngine, engine, oldHelper, helper] = candidates
  const selection = select()
  for (const patch of [{ clean: false }, { libraryId: undefined }, { projectId: input.projectId }, { branch: null }]) {
    const original = scope.roots[0]
    scope.roots[0] = { ...original, ...patch }
    assert.throws(() => select(), code('GATES_SCOPE_ROOTS_INVALID'))
    scope.roots[0] = original
  }
  const wrongProject = { ...engine, projectId: input.projectId }
  const wrongLibrary = { ...engine, libraryId: 'workspace:' + '1'.repeat(24) }
  assert.throws(() => select([wrongProject, wrongLibrary, helper]), code('GATES_REPOSITORY_MISSING'))
  assert.throws(() => select([oldEngine, wrongProject, oldHelper, helper]), code('GATES_CANDIDATE_MISMATCH'))
  assert.throws(() => select([engine, oldHelper]), code('GATES_CANDIDATE_MISMATCH'))
  const stale = { ...oldEngine, branch: scope.roots[0].branch, head: scope.roots[0].head }
  assert.throws(() => select([stale, engine, helper]), code('GATES_CANDIDATE_MISMATCH'))
  await assert.rejects(verify(selection, [engine]), code('GATES_REPOSITORY_MISSING'))
  await assert.rejects(verify(selection, [...candidates, { ...engine }]), code('GATES_REPOSITORY_AMBIGUOUS'))
  scope.roots[0].head = '0'.repeat(40)
  assert.throws(() => select(), code('GATES_CANDIDATE_MISMATCH'))
})

test('a second exact match invalidates selection and an already selected plan even if the duplicate is dirty', async t => {
  const { projectRoot, candidates, select, verify } = pair(t)
  const engine = candidates[1]
  const selected = select()
  const projectPath = join(projectRoot, 'duplicate')
  git(projectRoot, 'clone', '-q', '--local', engine.projectPath, projectPath)
  git(projectPath, 'remote', 'set-url', 'origin', 'https://' + engine.repository + '.git')
  const expanded = [...candidates, { ...engine, projectPath }]
  assert.throws(() => select(expanded), code('GATES_REPOSITORY_AMBIGUOUS'))
  writeFileSync(join(projectPath, 'sample.json'), '{}')
  assert.throws(() => select(expanded.toReversed()), code('GATES_REPOSITORY_AMBIGUOUS'))
  await assert.rejects(verify(selected, expanded), code('GATES_REPOSITORY_AMBIGUOUS'))
  git(engine.projectPath, 'branch', '-m', 'moved')
  git(projectPath, 'restore', 'sample.json')
  await assert.rejects(verify(selected, expanded), code('GATES_REPOSITORY_MISMATCH'))
})

test('missing, noncanonical, aliased and counterfeit roots cannot stand in for a registered tree', async t => {
  const { projectRoot, candidates, select, verify } = pair(t)
  const [, engine, , helper] = candidates
  const selected = select()
  const alias = join(projectRoot, 'alias')
  const nested = join(engine.projectPath, 'nested')
  const fake = join(projectRoot, 'impostor')
  symlinkSync(engine.projectPath, alias, 'dir')
  mkdirSync(nested)
  mkdirSync(fake)
  for (const name of ['.git', 'sample.json']) copyFileSync(join(engine.projectPath, name), join(fake, name))
  for (const projectPath of ['relative', engine.projectPath + '/.', alias, nested, fake, helper.projectPath])
    assert.throws(() => select([{ ...engine, projectPath }, helper]), code('GATES_REPOSITORY_MISMATCH'), projectPath)
  const absent = { ...engine, projectPath: join(projectRoot, 'missing') }
  assert.throws(() => select([...candidates, absent]), code('GATES_REPOSITORY_MISSING'))
  renameSync(engine.projectPath, engine.projectPath + '-moved')
  symlinkSync(engine.projectPath + '-moved', engine.projectPath, 'dir')
  await assert.rejects(verify(selected), code('GATES_REPOSITORY_MISMATCH'))
})

test('staged, untracked, unstaged and hidden changes stop a pinned candidate and its recheck', async t => {
  const { candidates, select, verify } = pair(t)
  const selected = select()
  const root = candidates[3].projectPath
  const sample = join(root, 'sample.json')
  const extra = join(root, 'extra')
  const dirty = () => assert.rejects(verify(selected), code('GATES_CANDIDATE_DIRTY'))
  writeFileSync(extra, 'untracked')
  assert.throws(() => select(), code('GATES_CANDIDATE_DIRTY'))
  await dirty()
  unlinkSync(extra)
  writeFileSync(sample, 'changed')
  await dirty()
  git(root, 'add', 'sample.json')
  await dirty()
  git(root, 'restore', '--staged', '--worktree', 'sample.json')
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git(root, 'update-index', '--' + flag, 'sample.json')
    writeFileSync(sample, 'hidden')
    assert.equal(git(root, 'status', '--porcelain'), '')
    await dirty()
    git(root, 'update-index', '--no-' + flag, 'sample.json')
    git(root, 'restore', 'sample.json')
  }
  assert.deepEqual(await verify(selected), selected.roots)
})

test('rechecking both repositories detects branch, commit and remote drift despite inherited Git overrides', async t => {
  const { candidates, select, verify } = pair(t)
  const selected = select()
  const root = candidates[3].projectPath
  git(root, 'switch', '-q', '--detach')
  await assert.rejects(verify(selected), code('GATES_CANDIDATE_MISMATCH'))
  git(root, 'switch', '-q', 'candidate')
  git(root, 'branch', '-m', 'different')
  await assert.rejects(verify(selected), code('GATES_CANDIDATE_MISMATCH'))
  git(root, 'branch', '-m', 'candidate')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'new candidate')
  await assert.rejects(verify(selected), code('GATES_CANDIDATE_MISMATCH'))
  git(root, 'remote', 'set-url', 'origin', 'https://example.org/unapproved.git')
  const original = process.env
  try {
    process.env = { ...original, GIT_DIR: join(candidates[0].projectPath, '.git'), GIT_WORK_TREE: root }
    await assert.rejects(verify(selected), code('GATES_REPOSITORY_MISMATCH'))
  } finally {
    process.env = original
  }
})
