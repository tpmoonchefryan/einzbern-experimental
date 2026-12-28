// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { runCli } from '../.baselines/einzbern/dist/build/packages/cli/src/index.js'
import { declareChainIdentity } from '../.baselines/einzbern/dist/build/packages/core/src/project-chain.js'
import { setConfigRecord } from '../.baselines/einzbern/dist/build/packages/core/src/config-records.js'
import { canonicalSha256, compareCanonicalText } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { bundleEntry } from '../.baselines/einzbern/scripts/lib/bundle.mjs'
import { gatePipeline } from '../scripts/gate-pipeline.mjs'
import { gateFixture } from '../eval/gate-scope-fixtures.mjs'

const root = resolve(import.meta.dirname, '..')
const token = () => randomBytes(6).toString('hex')
let bundle
async function candidate(directory) {
  if (process.env.GATE_PIPELINE_CLI) return resolve(process.env.GATE_PIPELINE_CLI)
  if (!bundle) {
    const { code } = await bundleEntry(join(root, '.baselines/einzbern/scripts/einzbern.mjs'))
    assert.equal(createHash('sha256').update(code).digest('hex'), '60bc2a9c27600a6ca4dfef08ed89a580ec01f2d479590bfa05c8593f1da8f929')
    bundle = gatePipeline(code)
  }
  mkdirSync(join(directory, 'scripts'))
  symlinkSync(root, join(directory, 'emx'), 'dir')
  const file = join(directory, 'scripts', 'einzbern-core.mjs')
  writeFileSync(file, bundle)
  return file
}

async function fixture(t, kind, { shared = false } = {}) {
  const { input, scope, paths, projectRoot, deviceHome } = gateFixture(t, kind)
  const entry = await candidate(projectRoot)
  const workspace = join(projectRoot, 'synthetic.ether')
  const target = shared ? workspace : join(projectRoot, 'target.ether')
  const log = join(projectRoot, 'called.log')
  const home = join(projectRoot, 'home')
  mkdirSync(home)
  const env = { HOME: home, EINZBERN_HOME: deviceHome, EINZBERN_HEAVY_LOCK_DIR: join(home, 'locks'),
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const clock = () => new Date(Date.UTC(2026, 10, 14, 12, 0, ++second)).toISOString().replace('.000Z', 'Z')
  let second = 0
  // Native CLI fixture administration is isolated, like the upstream CLI tests.
  // The candidate drives planning, execution and transitions without this surface.
  async function setup(verb, workspace, ...args) {
    const previous = process.env
    try {
      process.env = { ...env, EINZBERN_SURFACE: 'atelier' }
      let result = ''
      await runCli([verb, '--workspace', workspace, '--at', clock(), ...args], { write(data) { result += data } })
      return JSON.parse(result)
    } finally {
      process.env = previous
    }
  }
  function cli(verb, args, reasonCode, cwd = projectRoot) {
    const flags = [verb, '--workspace', workspace, ...args]
    if (!['work-show', 'work-project-context', 'gates-config-list', 'gates-plan'].includes(verb)) flags.push('--at', clock())
    const child = spawnSync(process.execPath, [entry, ...flags], {
      cwd, env, encoding: 'utf8', timeout: 45_000, maxBuffer: 16 * 1024 * 1024,
    })
    if (child.error) throw child.error
    if (process.env.GATE_PIPELINE_LOG) appendFileSync(process.env.GATE_PIPELINE_LOG,
      JSON.stringify({ kind, flags, status: child.status, stdout: child.stdout, stderr: child.stderr }) + '\n')
    assert.equal(child.status, reasonCode ? 1 : 0, JSON.stringify({ flags, stdout: child.stdout, stderr: child.stderr }))
    const result = JSON.parse(child.status ? child.stderr : child.stdout)
    if (reasonCode) assert.equal(result.reasonCode, reasonCode, JSON.stringify(result))
    return result
  }

  const libraryId = (await setup('init', workspace)).workspaceId
  const targetLibrary = shared ? libraryId : (await setup('init', target)).workspaceId
  if (!shared) for (const [library, role] of [[workspace, 'coordination'], [target, 'project']])
    await setup('chain-declare', library, '--role', role, '--coordination-library-id', libraryId)
  const project = async library => (await setup('project-create', library, '--external-key', 'P-' + token(), '--name', token())).record.id
  const projectId = await project(workspace), targetId = await project(target)
  if (shared) {
    const previous = process.env
    try {
      process.env = env
      await declareChainIdentity(workspace, { role: 'shared', coordinationLibraryId: libraryId }, { occurredAt: clock() })
      for (const [id, role] of [[projectId, 'coordination'], [targetId, 'project']])
        await setConfigRecord(workspace, { collection: 'chain', key: 'identity', projectId: id,
          value: { role, coordinationLibraryId: libraryId }, occurredAt: clock() })
    } finally {
      process.env = previous
    }
  }
  const reference = { libraryId: targetLibrary, projectId: targetId }
  const flags = ['--project-id', projectId]
  const register = async (directory, library, project) => {
    const previous = process.env
    try {
      process.env = { ...env, EINZBERN_SURFACE: 'atelier' }
      await runCli(['library-register', '--project', directory, '--library', library, '--at', clock(),
        ...project ? ['--project-id', project] : []], { write() {} })
    } finally {
      process.env = previous
    }
  }
  await register(projectRoot, workspace, shared ? projectId : undefined)
  for (const path of paths) await register(path, target, targetId)
  const relation = ['--involved-projects', JSON.stringify({ state: 'selected', targets: [reference] })]
  async function create(kind, parentId) {
    return (await setup('work-create', workspace, ...flags, ...relation,
      '--external-key', 'W-' + token(), '--kind', kind, '--title', 'Synthetic ' + kind, '--status', 'active',
      ...parentId ? ['--parent-id', parentId] : [],
      ...kind === 'Story' ? ['--goal', 'Verify candidate', '--acceptance', 'The selected checks pass'] : [])).record.id
  }
  const anchorId = await create('Initiative')
  const epic = await create('Epic', anchorId)
  const story = await create('Story', epic)
  const other = await create('Story', epic)
  const minute = await setup('minutes-record', workspace, ...flags, '--external-key', 'M-' + token(),
    '--title', 'Synthetic scope', '--summary', 'Verify the synthetic scope', '--decisions', 'Bind declared gates',
    '--work-ids', anchorId, '--decided-by', 'owner:fixture')
  const sourceRef = minute.ids.find(id => id.startsWith('minutes:')) + '#D1'

  const command = (name, exit = 0, label = kind) => ['node', '-e',
    'require("node:fs").appendFileSync(process.argv[1],process.argv[2]+"\\n"); console.log(process.argv[2]); process.exit(require("./sample.json").label===process.argv[3]?Number(process.argv[4]):19)',
    log, name, label, String(exit)]
  const reuse = { source: ['sample.json'], portable: true, environment: ['FIXTURE_GATE_INPUT'] }
  const declare = (gate, extra = []) => setup('gates-config-set', workspace, ...flags, '--name', gate.name,
    '--root', gate.root, '--command', JSON.stringify(command(gate.name)), '--covers', gate.covers.join(','),
    '--release-only', String(gate.releaseOnly), '--order', String(gate.order), ...extra)
  for (const [i, gate] of scope.gates.entries()) await declare(gate, i === 0 ? ['--reuse', JSON.stringify(reuse)] : [])
  const targetGate = () => setup('gates-config-set', target, '--project-id', targetId,
    '--name', 'target:check', '--command', JSON.stringify(command('target:check')))
  const roots = scope.roots.map(item => ({ ...item, base: item.head }))
  const selected = { id: scope.id, anchorId, sourceRef, default: true,
    gates: scope.gates.map(gate => gate.name), roots,
    targets: [{ ...reference, gates: ['target:check'], roots: [{ ...roots[0], root: '.' }] }] }
  const inactive = input.scopes.find(row => row !== scope)
  const unrelated = inactive.gates[0]
  const off = { ...unrelated, name: 'unrelated:product' }
  await declare(off)
  const config = { field: 'gate.scopes', schemaVersion: 'einzbern.gate-scopes.v1', scopes: [selected,
    { id: inactive.id, anchorId: inactive.anchorId, sourceRef: inactive.sourceRef,
      targets: [{ ...reference, gates: [], roots: [] }], gates: [off.name], roots: inactive.roots.map(row => ({ ...row, base: row.head })) }] }
  const versions = [], anchors = [anchorId]
  const configure = async (value = config, actor = 'owner:governance') => {
    let ref = value
    if (typeof value !== 'string') {
      const file = join(home, token() + '.json')
      writeFileSync(file, JSON.stringify([JSON.stringify(value)]))
      const decision = await setup('minutes-record', workspace, ...flags, '--external-key', 'M-' + token(),
        '--title', 'Gate mappings', '--summary', 'Approved paths and baselines', '--decisions-file', file,
        '--work-ids', anchors.join(','), '--decided-by', actor, ...versions.length ? ['--coexists', versions.join(',')] : [])
      ref = decision.ids.find(id => id.startsWith('minutes:')) + '#D1'
      versions.push(ref)
    }
    await setup('variable-set', workspace, ...flags, '--name', 'gate.scopes', '--type', 'string', '--value', ref)
    return ref
  }
  const map = await configure()
  const gates = (verb, ids = [story], extra = [], reason) => cli('gates-' + verb,
    [...ids.length ? ['--work-id', ids.join(',')] : flags, ...extra], reason)
  const transition = (id, status, reason) => cli('work-transition', ['--id', id, '--status', status,
    '--summary', status === 'validated' ? 'Synthetic independent report' : 'Synthetic transition'], reason)
  const batch = (ids, status, reason, more = []) => {
    const path = join(projectRoot, token() + '.json')
    writeFileSync(path, JSON.stringify({ schemaVersion: 'tcrn.work-batch.v1',
      members: [...more, ...ids.map(id => ({ verb: 'work-transition', id, status, summary: 'Synthetic report' }))] }))
    return cli('work-batch', ['--from-file', path], reason)
  }
  const ready = () => batch([story, other, epic], 'pending-validate')
  const calls = () => readFileSync(log, 'utf8').trim().split('\n')
  return { projectRoot, workspace, target, map, flags, setup, targetId, paths, scope, config, selected, epic, story, other,
    gates, transition, batch, configure, cli, env, command, reuse, declare, targetGate, ready, calls, register, create, anchors, reference }
}

test('managed CLI refuses an illegal jump before roots and verifies individual and batch closure against actual runs', async t => {
  const f = await fixture(t, 'data')
  const { story, other, epic, gates, transition, batch } = f
  const base = ['--base', 'HEAD']
  assert.match(transition(story, 'validated', 'WORKSPACE_INPUT_INVALID').error, /pending-validate/)
  assert.match(batch([story], 'validated', 'WORK_BATCH_REFUSED').error, /pending-validate/)
  transition(story, 'pending-validate')
  batch([other, epic], 'pending-validate')
  gates('plan', [story], base, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  transition(story, 'validated', 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  await f.targetGate()
  const planned = gates('plan', [story], base)
  assert.deepEqual(planned.library[0].plan.gates.map(g => g.name), ['AC-FACTS', 'AC-MODEL', 'AC-EVAL'])
  assert.equal(planned.targets.length, 1)
  assert.deepEqual(planned.targets[0].reference, f.reference)
  assert.equal(planned.targets[0].workId, story)
  assert.equal(planned.targets[0].handoff.workRevision, planned.targets[0].workRevision)
  assert.equal(planned.scopes[0].components[0].candidates[0].head, f.selected.roots[0].head)
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_RUN')
  const run = gates('run', [story, other], base)
  assert.equal(run.ok, true)
  assert.equal(run.library.length, 2)
  assert.equal(run.targets.length, 2)
  assert.equal(f.calls().length, 8)
  assert.equal(transition(story, 'validated').doneGates.checked, true)
  const stale = f.cli('work-transition', ['--id', story, '--status', 'validated', '--expected-revision', '1'], 'WORKSPACE_INPUT_INVALID')
  assert.match(stale.error, /revision changed/)
  assert.equal(batch([other], 'validated').doneGates.checked, true)
  assert.equal(batch([story, other], 'done').doneGates.targets.length, 4)
  assert.equal(f.calls().length, 8)
})

const base = ['--base', 'HEAD']
const release = ['--release', 'true']
const actualGit = (path, ...args) => execFileSync('git', ['-C', path, '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@example.org', '-c', 'commit.gpgsign=false', ...args],
{ encoding: 'utf8', env: { PATH: process.env.PATH, HOME: path, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

test('experimental dual repository proofs reject ad hoc evidence, altered receipts, missing logs, wrong identity and stale input', async t => {
  const f = await fixture(t, 'experimental')
  await f.targetGate()
  f.ready()
  const { gates, story, transition } = f
  const gate = f.scope.gates[0]
  const checks = join(f.projectRoot, 'checks.json')
  writeFileSync(checks, JSON.stringify([{ name: gate.name, command: f.command(gate.name), root: gate.root, reuse: f.reuse }]))
  const adHoc = [...base, '--project', f.projectRoot, '--checks-from', checks]
  assert.equal(gates('run', [story], adHoc).run.evidenceOnly, true)
  assert.equal(gates('plan', [story], adHoc).verification[0].action, 'reuse')
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_RUN')
  const plan = () => gates('plan', [story], base).library[0]
  assert.equal(plan().verification[0].action, 'run')
  const original = gates('run', [story], base)
  assert.equal(original.ok, true)
  assert.deepEqual(f.calls(), [gate.name, gate.name, 'helper:test', 'target:check'])
  assert.equal(plan().verification[0].action, 'reuse')
  const current = gates('run', [story], base)
  assert.equal(current.library[0].run.gates[0].verification.mode, 'reused')
  assert.deepEqual(f.calls(), [gate.name, gate.name, 'helper:test', 'target:check', 'helper:test', 'target:check'])
  const { recordPath, run } = current.library[0]
  const raw = readFileSync(recordPath)
  for (const changed of [
    { ...run, base: 'HEAD' }, { ...run, evidenceOnly: true }, { ...run, involvedScope: 'f'.repeat(64) },
    { ...run, gates: run.gates.map((g, i) => i ? g : { ...g, verification: undefined }) },
    { ...run, gates: run.gates.slice(1) }, current.targets[0].run,
  ]) {
    writeFileSync(recordPath, JSON.stringify(changed))
    transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  }
  writeFileSync(recordPath, raw)
  const first = original.library[0]
  const firstRaw = readFileSync(first.recordPath)
  writeFileSync(first.recordPath, JSON.stringify({ ...first.run, workIds: [f.other] }))
  assert.equal(plan().verification[0].action, 'run')
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  writeFileSync(first.recordPath, firstRaw)
  const log = join(dirname(recordPath), run.gates[1].outputFile)
  const contents = readFileSync(log)
  writeFileSync(log, Buffer.alloc(contents.length, 65))
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  renameSync(log, log + '.missing')
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  writeFileSync(log, contents)
  const sample = join(f.paths[1], 'sample.json')
  const saved = readFileSync(sample)
  writeFileSync(sample, JSON.stringify({ label: 'experimental', changed: true }))
  assert.equal(plan().verification[0].action, 'run')
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  writeFileSync(sample, saved)
  f.env.FIXTURE_GATE_INPUT = 'changed'
  assert.equal(plan().verification[0].action, 'run')
  transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  delete f.env.FIXTURE_GATE_INPUT
  assert.equal(plan().verification[0].action, 'reuse')
  assert.equal(transition(story, 'validated').doneGates.runId, run.runId)
})

test('same name and valid prior baseline cannot relabel a result, and scope changes inside a batch cannot close it', async t => {
  const f = await fixture(t, 'experimental')
  await f.targetGate()
  f.ready()
  const { story, gates, transition } = f
  const gate = f.scope.gates[0]
  const path = f.paths[0]
  const previous = actualGit(path, 'rev-parse', 'HEAD')
  actualGit(path, 'commit', '--allow-empty', '-q', '-m', 'new candidate')
  gates('plan', [story], base, 'GATES_CANDIDATE_MISMATCH')
  const head = actualGit(path, 'rev-parse', 'HEAD')
  for (const row of [f.selected.roots[0], f.selected.targets[0].roots[0]]) Object.assign(row, { head, base: head })
  const originalMap = await f.configure()
  const first = gates('run', [story], base)
  const prior = structuredClone(f.config)
  prior.scopes[0].roots[0].base = previous
  await f.configure(prior)
  gates('plan', [story], base, 'GATES_BASE_INVALID')
  const byRoot = JSON.stringify({ [f.selected.roots[0].root]: previous })
  const older = gates('plan', [story], [...base, '--base-by-root', byRoot])
  assert.notEqual(older.scopes[0].digest, first.scopes[0].digest)
  assert.equal(older.library[0].verification[0].action, 'run')
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await f.configure(originalMap)
  const alternate = structuredClone(f.config)
  alternate.scopes[0].id = token()
  await f.configure(alternate)
  assert.equal(gates('plan', [story], base).library[0].verification[0].action, 'run')
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await f.configure(originalMap)
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', gate.name,
    '--command', JSON.stringify(f.command('different-command')))
  assert.equal(gates('plan', [story], base).library[0].verification[0].action, 'run')
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await f.declare(gate)
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', gate.name, '--order', '100')
  const reordered = gates('plan', [story], base)
  assert.equal(reordered.library[0].plan.declarationsDigest, first.library[0].run.declarationsDigest)
  assert.notEqual(reordered.scopes[0].digest, first.scopes[0].digest)
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await f.declare(gate)
  f.batch([story], 'validated', 'GATES_SCOPE_CHANGED', [{ verb: 'work-annotate', id: f.epic, scope: 'Extended scope' }])
  assert.equal(gates('plan', [story], base).scopes[0].digest, first.scopes[0].digest)
  await f.setup('work-annotate', f.workspace, '--id', f.epic, '--scope', 'Extended scope')
  transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', gate.name,
    '--command', JSON.stringify(f.command(gate.name, 2)))
  const red = gates('run', [story], base)
  assert.equal(red.ok, false)
  assert.deepEqual(red.library[0].requiredReds, [gate.name])
  transition(story, 'validated', 'WORK_DONE_GATES_RED')
})

test('stable ordinary and workless release keep all obligations, wrong worktrees and missing mappings fail closed', async t => {
  const f = await fixture(t, 'stable')
  const { story, gates } = f
  await f.targetGate()
  const expected = f.scope.gates.map(g => g.name)
  const plan = gates('plan', [story], base)
  assert.deepEqual(plan.library[0].plan.gates.map(g => g.name), expected.slice(0, 11))
  assert.ok(plan.library[0].plan.gates.every(g => g.required && g.matched.length === 0))
  const full = gates('plan', [], release)
  assert.deepEqual(full.gates.map(g => g.name), expected)
  assert.deepEqual(gates('run', [], release).run.gates.map(g => g.name), expected)
  assert.deepEqual(f.calls(), expected)
  gates('plan', [story], [...base, '--project', f.paths[0]], 'GATES_PROJECT_UNKNOWN')
  gates('plan', [story], [...base, '--base-by-root', '{"unknown":"HEAD"}'], 'GATES_BASE_INVALID')
  await f.configure({ ...f.config, scopes: [] })
  gates('plan', [story], base, 'GATES_SCOPE_UNAVAILABLE')
  await f.configure({ ...f.config, scopes: [f.config.scopes[1]] })
  gates('plan', [story], base, 'GATES_SCOPE_UNAVAILABLE')
  await f.configure(f.map)
  assert.deepEqual(gates('plan', [], release).gates, full.gates)
  const duplicate = join(f.projectRoot, token())
  actualGit(f.projectRoot, 'clone', '--quiet', '--local', f.paths[0], duplicate)
  actualGit(duplicate, 'remote', 'set-url', 'origin', 'https://' + f.selected.roots[0].repository + '.git')
  await f.register(duplicate, f.target, f.targetId)
  gates('plan', [story], base, 'GATES_REPOSITORY_AMBIGUOUS')
})

test('only current Owner-approved, linked mappings may select native declarations and an unmapped legacy project keeps its native route', async t => {
  const f = await fixture(t, 'data')
  const { story, gates, config } = f
  await f.targetGate()
  const foreign = structuredClone(config)
  foreign.scopes[0].id = token()
  await f.configure(foreign, 'agent:fixture')
  gates('plan', [story], base, 'MODEL_WRITE_AUTHORIZATION_INVALID')
  for (const override of [{ command: ['node', '--version'] }, { roots: [{ ...f.selected.roots[0], projectPath: f.paths[0] }] }]) {
    const malformed = structuredClone(config)
    Object.assign(malformed.scopes[0], override)
    await f.configure(malformed)
    gates('plan', [story], base, 'GATES_SCOPE_UNAVAILABLE')
  }
  const unknown = structuredClone(config)
  unknown.scopes[0].gates.push('not-declared')
  await f.configure(unknown)
  gates('plan', [story], base, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  const unlinked = structuredClone(config)
  unlinked.scopes[0].sourceRef = config.scopes[1].sourceRef
  await f.configure(unlinked)
  gates('plan', [story], base, 'GATES_SCOPE_AUTHORITY_INVALID')
  await f.configure(f.map)
  await f.setup('minutes-record', f.workspace, ...f.flags, '--external-key', 'M-' + token(),
    '--title', 'Retire the synthetic mappings', '--summary', 'No further use', '--decisions', 'Retire prior route',
    '--withdraws', f.map, '--decided-by', 'owner:governance')
  gates('plan', [story], base, 'GATES_SCOPE_UNAVAILABLE')
  // Roll back in the disposable library only. The unrelated absent product
  // root is once more a dependency of the original native plan.
  await f.setup('variable-remove', f.workspace, ...f.flags, '--name', 'gate.scopes')
  const old = gates('plan', [story], base)
  assert.equal(old.ok, false)
  assert.equal(old.library[0].reasonCode, 'GATES_ROOT_INVALID')
  await f.setup('gates-config-remove', f.workspace, ...f.flags, '--name', 'unrelated:product')
  const restored = gates('plan', [story], base)
  assert.equal(restored.ok, true)
  assert.equal(restored.scopes, undefined)
  assert.deepEqual(restored.library[0].plan.gates.map(g => g.name), f.selected.gates)
})

test('one coordination project dispatches all three authorized scopes to one involved project without borrowing a checkout', async t => {
  const f = await fixture(t, 'data')
  await f.targetGate()
  await f.setup('gates-config-remove', f.workspace, ...f.flags, '--name', 'unrelated:product')
  f.config.scopes = [f.selected]
  f.selected.default = false
  const stories = { data: f.story }
  const unavailable = []
  for (const kind of ['stable', 'experimental']) {
    const { scope, paths } = gateFixture(t, kind)
    const anchorId = await f.create('Initiative')
    const epic = await f.create('Epic', anchorId)
    stories[kind] = await f.create('Story', epic)
    f.anchors.push(anchorId)
    const minute = await f.setup('minutes-record', f.workspace, ...f.flags, '--external-key', 'M-' + token(),
      '--title', kind, '--summary', 'Product authorization', '--decisions', 'Verify ' + kind + ' ' + token(),
      '--work-ids', anchorId, '--decided-by', 'owner:fixture')
    const sourceRef = minute.ids.find(id => id.startsWith('minutes:')) + '#D1'
    const roots = scope.roots.map(row => ({ ...row, base: row.head }))
    for (const [i, root] of roots.entries()) {
      const path = join(f.projectRoot, root.root)
      renameSync(paths[i], path)
      await f.register(path, f.target, f.targetId)
      unavailable.push(path)
    }
    const gates = []
    for (const gate of scope.gates) {
      const key = kind + ':' + gate.name
      await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', key,
        '--command', JSON.stringify(f.command(key, 0, kind)), '--root', gate.root,
        '--covers', gate.covers.join(','), '--release-only', String(gate.releaseOnly), '--order', String(gate.order))
      gates.push({ key, name: gate.name })
    }
    const key = 'target:' + kind
    const portable = kind === 'experimental'
    const repository = roots[0].repository
    await f.setup('gates-config-set', f.target, '--project-id', f.targetId, '--name', key,
      '--command', JSON.stringify(f.command(key, 0, kind)), ...portable ? ['--repository', repository] : [])
    const root = portable ? 'git://' + repository + '?root=.' : '.'
    f.config.scopes.push({ id: scope.id, anchorId, sourceRef, gates, roots, default: !portable,
      targets: [{ ...f.reference, gates: [key], roots: [{ ...roots[0], root }] }] })
  }
  await f.configure()
  const { gates } = f
  gates('run', [stories.stable, stories.experimental], base, 'GATES_SCOPE_MIXED')
  const full = gates('plan', [], release)
  assert.equal(full.gates.length, 15)
  const stable = gates('run', [stories.stable], base)
  const experimental = gates('run', [stories.experimental], base)
  assert.equal(stable.library[0].run.gates.length, 11)
  assert.equal(experimental.library[0].run.gates.length, 2)
  assert.equal(stable.library[0].run.gates[0].name, experimental.library[0].run.gates[0].name)
  assert.notEqual(stable.library[0].run.declarationsDigest, experimental.library[0].run.declarationsDigest)
  assert.notEqual(stable.scopes[0].digest, experimental.scopes[0].digest)
  assert.equal(stable.ok && experimental.ok, true)
  assert.equal(f.calls().length, 15)
  actualGit(unavailable[0], 'remote', 'set-url', 'origin', 'https://example.org/other.git')
  gates('plan', [stories.stable], base, 'GATES_REPOSITORY_MISMATCH')
  for (const path of unavailable) renameSync(path, path + '.unavailable')
  await f.setup('work-annotate', f.workspace, '--id', f.epic, '--gates', 'AC-FACTS')
  const data = gates('run', [stories.data], base)
  assert.equal(data.ok, true)
  assert.deepEqual(data.library[0].run.gates.map(g => g.name), f.selected.gates)
  assert.deepEqual(f.calls().slice(-4), [...f.selected.gates, 'target:check'])
})

test('a command that changes the candidate cannot publish reusable proof or complete the Story', async t => {
  const f = await fixture(t, 'experimental')
  await f.targetGate()
  f.ready()
  const file = join(f.paths[1], 'untracked-input')
  const bad = ['node', '-e', 'require("node:fs").writeFileSync(process.argv[1],"changed")', file]
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', 'helper:test', '--command', JSON.stringify(bad))
  f.gates('run', [f.story], base, 'GATES_SCOPE_CHANGED')
  assert.deepEqual(f.calls(), ['engine:test'])
  unlinkSync(file)
  const plan = f.gates('plan', [f.story], base)
  assert.equal(plan.library[0].verification[0].action, 'run')
  assert.equal(plan.library[0].verification[0].reason, 'invalid-scope-receipt')
  f.transition(f.story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
})


test('shared library retains separate project obligations through release verification and individual completion', async t => {
  const f = await fixture(t, 'data', { shared: true })
  await f.targetGate()
  f.ready()
  const ordinary = f.gates('plan', [f.story], base)
  const run = f.gates('run', [f.story], release)
  const [owner, target] = [run.library[0], run.targets[0]]
  assert.equal(owner.libraryId, target.libraryId)
  assert.notEqual(owner.projectId, target.projectId)
  assert.notEqual(owner.gateScope, target.gateScope)
  assert.notEqual(ordinary.scopes[0].digest, run.scopes[0].digest)
  assert.equal(owner.run.release, true)
  assert.equal(f.transition(f.story, 'validated').doneGates.runId, owner.run.runId)
  assert.deepEqual(f.transition(f.story, 'done').doneGates.targets.map(row => row.runId), [owner.run.runId, target.run.runId])
})

test('explicit native obligations survive aliases, inherited work bindings and target projection', async t => {
  const f = await fixture(t, 'data')
  await f.targetGate()
  f.ready()
  const { story, gates, transition, selected } = f
  const missing = 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE'
  const target = (name, covers) => f.setup('gates-config-set', f.target, '--project-id', f.targetId, '--name', name,
    '--required', 'false', '--covers', covers, '--command', JSON.stringify(f.command(name, 2)))
  await target('target:explicit', story)
  gates('run', [story], base, missing)
  transition(story, 'validated', missing)
  // Listing the actual key in a different row and shadowing it in this
  // row with an alias are not proof of the bound native declaration.
  f.config.scopes[1].targets[0].gates.push('target:explicit')
  selected.targets[0].gates = [{ key: 'target:check', name: 'target:explicit' }]
  await f.configure()
  gates('plan', [story], base, missing)
  selected.targets[0].gates = ['target:check', { key: 'target:explicit', name: 'target:alias' }]
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', 'owner:explicit',
    '--root', selected.roots[0].root, '--required', 'false', '--covers', f.epic, '--command', JSON.stringify(f.command('owner:explicit')))
  f.config.scopes[1].gates.push('owner:explicit')
  await f.configure()
  gates('plan', [story], base, missing)
  selected.gates.push({ key: 'owner:explicit', name: 'owner:alias' })
  await f.configure()
  const run = gates('run', [story], base)
  assert.equal(run.ok, false)
  assert.deepEqual(run.library[0].run.gates.find(g => g.name === 'owner:alias').matchedWorkIds, [story])
  assert.deepEqual(run.targets[0].run.reds, ['target:alias'])
  assert.deepEqual(run.targets[0].run.gates.find(g => g.name === 'target:alias').matchedWorkIds, [story])
  transition(story, 'validated', 'WORK_DONE_GATES_RED')
  await target('AC-MODEL', 'never/**')
  await f.setup('work-annotate', f.workspace, '--id', f.epic, '--gates', 'AC-MODEL')
  gates('plan', [story], base, missing)
  assert.equal(f.cli('work-show', ['--id', story]).record.status, 'pending-validate')
})

test('hidden tracked and intent-to-add inputs bind the second owner checkout and a separate target-only checkout', async t => {
  const f = await fixture(t, 'experimental')
  const { scope: separate, paths: [target] } = gateFixture(t, 'experimental')
  const root = separate.roots[0]
  await f.register(target, f.target, f.targetId)
  await f.setup('gates-config-set', f.target, '--project-id', f.targetId, '--name', 'target:check',
    '--repository', root.repository, '--command', JSON.stringify(f.command('target:check')))
  f.selected.targets[0].roots = [{ ...root, base: root.head, root: 'git://' + root.repository + '?root=.' }]
  await f.configure()
  f.ready()
  const { gates, story, transition } = f
  const second = f.paths[1]
  // Set flags *before* running. Neither index flags nor HEAD change during
  // the mutations, so detecting this requires the bytes on disk.
  actualGit(second, 'update-index', '--assume-unchanged', 'sample.json')
  actualGit(target, 'update-index', '--skip-worktree', 'sample.json')
  const added = join(target, 'intent.json')
  writeFileSync(added, '{}')
  actualGit(target, 'add', '-N', 'intent.json')
  const first = gates('run', [story], base)
  assert.equal(first.ok, true)
  const plan = () => gates('plan', [story], base)
  assert.equal(plan().library[0].verification[0].action, 'reuse')
  for (const [index, path, name] of [[0, second, 'helper:test'], [1, target, 'target:check'], [1, target, 'intent']]) {
    const file = name === 'intent' ? added : join(path, 'sample.json')
    const original = readFileSync(file)
    writeFileSync(file, JSON.stringify({ label: 'invalid' }))
    const changed = plan()
    const oldComponent = first.scopes[0].components[index]
    const current = changed.scopes[0].components[index]
    assert.notEqual(current.sourceDigest, oldComponent.sourceDigest)
    if (name !== 'intent') {
      assert.equal(current.treeDigest, oldComponent.treeDigest)
      const [program, ...argv] = f.command(name)
      assert.equal(spawnSync(program, argv, { cwd: path, env: f.env }).status, 19)
    }
    assert.notEqual(changed.scopes[0].digest, first.scopes[0].digest)
    assert.equal(changed.library[0].verification[0].action, 'run')
    transition(story, 'validated', 'GATES_SCOPE_CHANGED')
    writeFileSync(file, original)
  }
  assert.equal(plan().library[0].verification[0].action, 'reuse')
  assert.equal(transition(story, 'validated').doneGates.checked, true)
})

test('a later command cannot replace or remove prior raw or reused output before receipt publication', async t => {
  const f = await fixture(t, 'data')
  await f.targetGate()
  f.ready()
  const { story, gates, transition } = f
  const rewrite = ['node', '-e', `
    const fs = require('node:fs'), which = process.env.FIXTURE_REWRITE
    if (!which) process.exit(0)
    const prior = JSON.parse(process.env.EINZBERN_GATE_RUN_PRIOR).gates
    const index = which === 'reuse' ? 0 : 1
    const { sourceRunId, outputFile } = prior[index]
    if (index === 0 && !sourceRunId) process.exit(20)
    if (which === 'remove') fs.unlinkSync(outputFile)
    else fs.writeFileSync(outputFile, Buffer.alloc(fs.statSync(outputFile).size, 88))
  `]
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', 'AC-EVAL', '--command', JSON.stringify(rewrite))
  const first = gates('run', [story], base)
  const [executed, raw] = first.library[0].run.gates
  assert.equal(executed.scopeOutputSha256, executed.verification.outputSha256)
  assert.equal(raw.scopeOutputSha256, createHash('sha256').update('AC-MODEL\n').digest('hex'))
  assert.equal(raw.verification, undefined)
  for (const mode of ['reuse', 'raw', 'remove']) {
    f.env.FIXTURE_REWRITE = mode
    gates('run', [story], base, 'WORK_DONE_GATES_NOT_COVERED')
    transition(story, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
    assert.equal(gates('plan', [story], base).library[0].verification[0].action, 'run')
  }
  assert.equal(f.cli('work-show', ['--id', story]).record.status, 'pending-validate')
})

async function sharedProfiles(t) {
  const f = await fixture(t, 'experimental', { shared: true })
  const { id, anchorId, sourceRef } = f.selected
  const owner = { libraryId: f.reference.libraryId, projectId: f.flags[1] }
  const field = 'gate.profile.' + anchorId.slice(5)
  const config = { schemaVersion: 'einzbern.gate-profile.v1', field, id, anchorId, sourceRef }
  const native = project => f.cli('gates-config-list', ['--project-id', project.projectId]).records
    .sort((a, b) => compareCanonicalText(a.name, b.name))
  const versions = new Map([[owner, [f.map]], [f.reference, []]])
  const select = (project, ref) => ref
    ? f.setup('variable-set', f.workspace, '--project-id', project.projectId, '--name', field, '--type', 'string', '--value', ref)
    : f.setup('variable-remove', f.workspace, '--project-id', project.projectId, '--name', field)
  const write = async (project, profile, actor = 'owner:governance') => {
    const previous = versions.get(project)
    const file = join(f.projectRoot, token() + '.json')
    writeFileSync(file, JSON.stringify([JSON.stringify(profile)]))
    const decision = await f.setup('minutes-record', f.workspace, '--project-id', project.projectId,
      '--external-key', 'M-' + token(), '--title', 'Independent declarations', '--summary', 'Verify the shared worktrees',
      '--decisions-file', file, '--decided-by', actor, ...previous.length ? ['--coexists', previous.join(',')] : [],
      ...project === owner ? ['--work-ids', anchorId] : [])
    const ref = decision.ids.find(key => key.startsWith('minutes:')) + '#D1'
    previous.push(ref)
    await select(project, ref)
    return ref
  }
  const context = id => f.cli('work-project-context', ['--id', id]).contexts[0]
  await f.setup('variable-remove', f.workspace, ...f.flags, '--name', 'gate.scopes')
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', 'unrelated:product', '--release-only', 'true')
  const roots = f.selected.roots.map(row => ({ ...row, ...f.reference, clean: true }))
  const gate = (name, root, order, releaseOnly = false) => ({
    root, name, order, releaseOnly, covers: ['**'], enabled: true, required: true, command: f.command(name),
  })
  const target = { ...config, nativeDigest: canonicalSha256(native(f.reference)), owner,
    roots: [{ ...roots[0], root: '.' }], gates: [gate('target:engine', '.', 1)] }
  const old = native(owner)
  const source = { ...config, nativeDigest: canonicalSha256(old), roots,
    gates: [gate('experimental:engine', roots[0].root, 1), gate('experimental:helper', roots[1].root, 2),
      gate('experimental:release', roots[1].root, 3, true)] }
  const configure = async () => {
    const profileRef = await write(f.reference, target)
    source.targets = [{ ...f.reference, profileRef }]
    const mapRef = await write(owner, source)
    return { mapRef, profileRef }
  }
  return { ...f, targetProfile: target, source, owner, context, select, write, native, old, configure }
}

test('shared initiative profiles verify registered checkouts and both approvals without changing native requests', async t => {
  const f = await sharedProfiles(t)
  const { story, other, gates, source, owner, context } = f
  const oldChain = await f.create('Initiative')
  const oldStory = await f.create('Story', await f.create('Epic', oldChain))
  const legacy = () => gates('plan', [oldStory], base)
  const old = legacy()
  assert.equal(old.ok, false)
  assert.deepEqual(context(story).readiness.gates.missing, ['gate.declarations'])
  for (const [index, path] of f.paths.entries()) {
    const previous = join(f.projectRoot, token())
    actualGit(f.projectRoot, 'clone', '--quiet', '--local', path, previous)
    actualGit(previous, 'remote', 'set-url', 'origin', 'https://' + source.roots[index].repository + '.git')
    actualGit(previous, 'switch', '--quiet', '-c', 'prior')
    await f.register(previous, f.workspace, f.targetId)
  }
  const { mapRef, profileRef } = await f.configure()
  assert.deepEqual(f.native(owner), f.old)
  assert.deepEqual(f.native(f.reference), [])
  const anotherRoot = join(f.projectRoot, token())
  mkdirSync(anotherRoot)
  await f.register(anotherRoot, f.workspace, owner.projectId)
  gates('plan', [story], [...base, '--project', anotherRoot], 'GATES_PROJECT_UNKNOWN')
  const inferred = f.cli('gates-plan', ['--work-id', story, ...base], undefined, anotherRoot)
  assert.equal(inferred.library[0].projectRoot, f.projectRoot)
  assert.equal(context(oldStory).readiness.gates.ready, false)
  const actual = context(story)
  assert.equal(actual.readiness.gates.ready, true)
  assert.equal(actual.readiness.gates.profileRef, profileRef)
  assert.deepEqual(actual.handoff.readiness.gates, actual.readiness.gates)
  assert.equal(actual.handoff.variables.some(row => row.key === source.field), false)
  assert.equal(legacy().library[0].reasonCode, old.library[0].reasonCode)
  gates('plan', [], release, 'GATES_ROOT_INVALID')
  gates('plan', [story, oldStory], base, 'GATES_SCOPE_MIXED')
  const ordinary = gates('plan', [story, other], base)
  assert.equal(ordinary.ok, true)
  assert.equal(ordinary.scopes.length, 2)
  for (const [index, binding] of ordinary.scopes.entries()) {
    assert.equal(binding.mapRef, mapRef)
    assert.deepEqual(binding.components.map(part => part.profileRef), [mapRef, profileRef])
    assert.equal(ordinary.targets[index].handoff.workId, ordinary.library[index].workIds[0])
    assert.equal(ordinary.targets[index].handoff.readiness.gates.ready, true)
    assert.equal(ordinary.targets[index].projectRoot, f.paths[0])
    assert.deepEqual(binding.components[0].candidates.map(row => row.projectPath), f.paths)
    assert.deepEqual(ordinary.library[index].plan.gates.map(row => row.name), ['experimental:engine', 'experimental:helper'])
  }
  f.ready()
  const run = gates('run', [story], base)
  assert.equal(run.ok, true)
  assert.deepEqual(f.calls(), ['experimental:engine', 'experimental:helper', 'target:engine'])
  const full = gates('run', [other], release)
  assert.equal(full.ok, true)
  assert.deepEqual(f.calls().slice(-4), ['experimental:engine', 'experimental:helper', 'experimental:release', 'target:engine'])
  const validated = f.cli('work-transition', ['--id', story, '--status', 'validated',
    '--summary', 'Independent report'], undefined, anotherRoot)
  assert.equal(validated.doneGates.checked, true)
  assert.equal(f.batch([other], 'validated').doneGates.checked, true)
  assert.equal(f.batch([story, other], 'done').doneGates.targets.length, 4)
  await f.select(owner, null)
  await f.select(f.reference, null)
  assert.equal(context(story).readiness.gates.ready, false)
  assert.equal(legacy().library[0].reasonCode, old.library[0].reasonCode)
})

test('shared profile batch checks each command once and binds each Story to the original evidence', async t => {
  const f = await sharedProfiles(t)
  const { story, other, gates, transition } = f
  f.ready()
  f.source.batch = f.targetProfile.batch = 'shared-run-v1'
  await f.configure()
  const result = gates('run', [story, other], release)
  const calls = ['experimental:engine', 'experimental:helper', 'experimental:release', 'target:engine']
  assert.equal(result.ok, true)
  assert.deepEqual(f.calls(), calls)
  const [first, next] = result.library.map(part => part.workIds[0])
  assert.deepEqual(new Set([first, next]), new Set([story, other]))
  for (const [origin, follower] of [result.library, result.targets]) {
    assert.deepEqual(origin.workIds, [first])
    assert.deepEqual(follower.workIds, [next])
    assert.notEqual(origin.gateScope, follower.gateScope)
    assert.deepEqual(follower.run, origin.run)
    assert.deepEqual(follower.recordPath, origin.recordPath)
    assert.deepEqual(new Set(origin.run.workIds), new Set([first, next]))
    for (const gate of origin.run.gates) {
      assert.deepEqual(new Set(gate.matchedWorkIds), new Set([first, next]))
      assert.equal(gate.outputFile.split('/')[0], origin.run.runId)
      const bytes = readFileSync(join(dirname(origin.recordPath), gate.outputFile))
      assert.equal(createHash('sha256').update(bytes).digest('hex'), gate.scopeOutputSha256)
    }
  }
  // Both cursors stay untouched. Losing the shared proof or changing
  // even one byte in its log must still prevent individual closure.
  const source = result.library[0], target = result.targets[0]
  const log = join(dirname(source.recordPath), source.run.gates[0].outputFile)
  const bytes = readFileSync(log)
  const changed = Buffer.from(bytes)
  changed[0] ^= 1
  writeFileSync(log, changed)
  transition(next, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  writeFileSync(log, bytes)
  const receipt = join(dirname(target.recordPath), target.run.runId, 'scope-receipt.json')
  renameSync(receipt, receipt + '.missing')
  transition(next, 'validated', 'WORK_DONE_GATES_NOT_COVERED')
  renameSync(receipt + '.missing', receipt)
  for (const id of [next, first]) assert.equal(transition(id, 'validated').doneGates.checked, true)
  for (const id of [first, next]) assert.equal(transition(id, 'done').doneGates.checked, true)
  assert.deepEqual(f.calls(), calls)
})

test('missing, unapproved, mismatched and changed shared profiles cannot use an earlier formal receipt', async t => {
  const f = await sharedProfiles(t)
  const { story, gates, source, owner, targetProfile, write, select } = f
  f.ready()
  const { mapRef, profileRef } = await f.configure()
  assert.equal(gates('run', [story], base).ok, true)
  await select(f.reference, null)
  gates('plan', [story], base, 'GATES_SCOPE_UNAVAILABLE')
  assert.equal(f.context(story).readiness.gates.ready, false)
  await write(f.reference, { ...targetProfile, id: token() })
  f.transition(story, 'validated', 'GATES_SCOPE_UNAVAILABLE')
  await select(f.reference, profileRef)
  for (const subset of [[], source.gates.slice(0, 2), source.gates.filter(gate => gate.order !== 2)]) {
    await write(owner, { ...source, gates: subset })
    gates('plan', [story], base, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  }
  await write(owner, { ...source, nativeDigest: '0'.repeat(64) })
  gates('plan', [story], base, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  await write(owner, source, 'owner:other')
  gates('plan', [story], base, 'MODEL_WRITE_AUTHORIZATION_INVALID')
  const different = structuredClone(source)
  different.roots[0].base = '0'.repeat(40)
  await write(owner, different)
  gates('plan', [story], base, 'GATES_SCOPE_ROOTS_INVALID')
  await write(owner, source)
  f.transition(story, 'validated', 'GATES_SCOPE_CHANGED')
  await select(owner, mapRef)
  assert.equal(f.transition(story, 'validated').doneGates.checked, true)
})

test('a shared profile rechecks both worktrees before the next command and rejects changed native obligations', async t => {
  const f = await sharedProfiles(t)
  const { story, gates, source, owner, write } = f
  const file = join(f.paths[1], 'drift')
  const original = source.gates[0]
  source.gates[0] = { ...original, command: ['node', '-e', 'require("node:fs").writeFileSync(process.argv[1], "drift")', file] }
  await f.configure()
  gates('run', [story], base, 'GATES_CANDIDATE_DIRTY')
  assert.throws(() => f.calls(), { code: 'ENOENT' })
  unlinkSync(file)
  source.gates[0] = original
  await write(owner, source)
  await f.setup('gates-config-set', f.workspace, ...f.flags, '--name', 'another:required',
    '--command', JSON.stringify(f.command('new-command')))
  gates('plan', [story], base, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  assert.equal(f.context(story).readiness.gates.ready, false)
})
