// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { deviceHome } from '../.baselines/einzbern/dist/build/packages/core/src/device-home.js'
import { gateFileSha256 } from '../.baselines/einzbern/dist/build/packages/core/src/gate-reuse.js'
import { listGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-config.js'
import { gateAppliesTo, gateBaseCommit, gateRootBinding, gateRootBindings, gateSourcePaths, planGates, resolveGateRoot } from '../.baselines/einzbern/dist/build/packages/core/src/gates-plan.js'
import { gateTreeState } from '../.baselines/einzbern/dist/build/packages/core/src/gates-run.js'
import { projectReferenceKey } from '../.baselines/einzbern/dist/build/packages/core/src/involved-projects.js'
import { localProbeTimeout } from '../.baselines/einzbern/dist/build/packages/core/src/io-policy.js'
import { minutesView, parseDecisionAddress } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { pathIsInside } from '../.baselines/einzbern/dist/build/packages/core/src/path-containment.js'
import { projectTargetHandoff, registeredProjectSnapshot, workProjectContexts } from '../.baselines/einzbern/dist/build/packages/core/src/project-chain.js'
import { scopedWorkspaceState } from '../.baselines/einzbern/dist/build/packages/core/src/project-scope.js'
import { readRegistry } from '../.baselines/einzbern/dist/build/packages/core/src/registry.js'
import { workContentContext } from '../.baselines/einzbern/dist/build/packages/core/src/work-content-context.js'
import { WORK_GATES_KEY, workGates, workSubjectKeys } from '../.baselines/einzbern/dist/build/packages/core/src/work-gates.js'
import { verifyWriteAuthorization } from '../.baselines/einzbern/dist/build/packages/core/src/write-authorization.js'
import { validateWorkspace } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'
import { canonicalJson, canonicalSha256 } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { RUNTIME_CAPACITY } from '../.baselines/einzbern/dist/build/scripts/lib/runtime-capacity.mjs'
import { selectGateScope, verifyGateRoots } from './gate-scope.mjs'
import { checkpoint, checkedRun, readCheckpoint, recordReceipt } from './gate-receipt.mjs'
import { gateProfile, profileContext } from './gate-profile.mjs'
import { sourceProof } from './identity.mjs'

function refuse(reasonCode, remedy, details = {}) {
  throw Object.assign(new Error(remedy), { reasonCode, details: { ...details, remedy } })
}

function missing(details = {}) {
  refuse('PROJECT_GATE_CONFIGURATION_UNAVAILABLE', 'Declare this scope’s gates in the exact owning or involved project.',
    { field: 'gate.declarations', ...details })
}

function invalid() {
  refuse('GATES_SCOPE_UNAVAILABLE', 'Restore the project’s non-exported gate.scopes variable and approved scope mappings.')
}

function exact(row, required, optional = []) {
  return !!row && typeof row === 'object' && !Array.isArray(row) &&
    required.every(key => Object.hasOwn(row, key)) &&
    Object.keys(row).every(key => required.includes(key) || optional.includes(key))
}

function validMapping(row) {
  const names = entry => Array.isArray(entry.gates) && entry.gates.every(gate =>
    typeof gate === 'string' || (exact(gate, ['key', 'name']) && typeof gate.key === 'string' && typeof gate.name === 'string'))
  const roots = entry => Array.isArray(entry.roots) && entry.roots.every(root =>
    exact(root, ['root', 'repository', 'head', 'base'], ['branch']) && typeof root.base === 'string')
  return exact(row, ['id', 'anchorId', 'sourceRef', 'targets', 'gates', 'roots'], ['default']) &&
    typeof row.id === 'string' && row.id.trim() && parseDecisionAddress(row.sourceRef) &&
    /^work:[a-f0-9]{24}$/u.test(row.anchorId) && (row.default === undefined || typeof row.default === 'boolean') &&
    names(row) && roots(row) && Array.isArray(row.targets) && row.targets.every(target =>
      exact(target, ['libraryId', 'projectId', 'gates', 'roots']) && typeof target.libraryId === 'string' &&
      typeof target.projectId === 'string' && names(target) && roots(target))
}

// Project-local only. An unrelated or inherited variable may not choose a
// project's commands. In particular, this map contains references, never argv.
async function mapping(state, { work, workIds, projectId }) {
  const maps = state.configRecords.filter(row => row.collection === 'variable' && row.key === 'gate.scopes')
  const owners = new Set(workIds.map(id => work.find(item => item.id === id && !item.tombstone)?.projectId))
  if (!workIds.length && projectId === undefined && maps.length > 1)
    refuse('GATES_SCOPE_AMBIGUOUS', 'Identify the owning project of this workless operation.')
  const owner = workIds.length ? [...owners][0] : projectId ?? maps[0]?.projectId
  if (!maps.some(row => row.projectId === owner)) {
    if (maps.some(row => row.projectId === undefined || owners.has(row.projectId) || row.projectId === projectId) ||
        (workIds.length && owners.has(undefined))) invalid()
    return null
  }
  if (!owner || owners.size > 1) refuse('GATES_SCOPE_MIXED', 'Split the work into single-project gate scopes.')
  if (projectId !== undefined && projectId !== owner)
    refuse('GATES_PROJECT_MISMATCH', 'Select the project that owns the work.')
  const entries = maps.filter(row => row.projectId === owner)
  const variable = entries[0].value
  if (entries.length !== 1 || variable.type !== 'string' || !Array.isArray(variable.exports) || variable.exports.length) invalid()
  const address = parseDecisionAddress(variable.value)
  const record = address && minutesView(state, 'valid').find(row =>
    row.id === address.minutesId && row.projectId === owner)
  const decision = record?.decisions.find(item => item.number === address.number)
  if (!decision) invalid()
  await verifyWriteAuthorization({ state, decidedIn: variable.value, target: 'gate.scopes' })
  let config
  try {
    config = JSON.parse(decision.text)
  } catch {
    invalid()
  }
  if (!exact(config, ['schemaVersion', 'field', 'scopes']) || config.field !== 'gate.scopes' ||
      config.schemaVersion !== 'einzbern.gate-scopes.v1' || !Array.isArray(config.scopes) ||
      !config.scopes.length || !config.scopes.every(validMapping)) invalid()
  const rows = config.scopes.map(row => ({ ...row, mapRef: variable.value,
    authorized: record.linkedWorkIds.includes(row.anchorId) && (!decision.targetProjects ||
      row.targets.length && row.targets.every(target => decision.targetProjects.some(ref => same(ref, target)))) }))
  return { owner, rows }
}

const keyOf = ref => typeof ref === 'string' ? ref : ref.key
const nameOf = ref => typeof ref === 'string' ? ref : ref.name

function declarations(view, row, allRows) {
  if (row?.profile) return row.profile.gates
  const available = listGates(view)
  const mapped = new Set(allRows.flatMap(entry => entry.gates.map(keyOf)))
  if (!row?.gates.length || new Set(row.gates.map(keyOf)).size !== row.gates.length ||
      available.some(gate => gate.enabled && gate.required && !mapped.has(gate.name))) missing()
  return row.gates.map(ref => {
    const gate = available.find(entry => entry.name === keyOf(ref))
    if (!gate) missing({ projectId: view.configurationProjectId })
    return { ...gate, name: nameOf(ref) }
  })
}

// Check the complete native table against the selected keys, not just their
// display names. A mapping in a different scope cannot satisfy an explicit
// work obligation. Use the owner's unfiltered subjects for targets as well.
function explicitBindings(view, row, subjects) {
  const selected = new Map(row.gates.map(ref => [keyOf(ref), nameOf(ref)]))
  for (const gate of listGates(view)) {
    if (!gate.enabled) continue
    const explicit = { ...gate, required: false }
    for (const subject of subjects) {
      if (!gateAppliesTo(explicit, subject.workId, subject)) continue
      if (row.profile && !row.profile.gates.some(entry => canonicalSha256(entry) === canonicalSha256(gate)))
        missing({ projectId: view.configurationProjectId, gate: gate.name, workId: subject.workId })
      if (!selected.has(gate.name) || (subject.gates.includes(gate.name) && selected.get(gate.name) !== gate.name))
        missing({ projectId: view.configurationProjectId, gate: gate.name, workId: subject.workId })
    }
  }
}

function gateView(view, gates) {
  return {
    ...view,
    configRecords: [...view.configRecords.filter(row => row.collection !== 'gate'),
      ...gates.map(({ name, ...value }) => ({ collection: 'gate', projectId: view.configurationProjectId, key: name, value }))],
  }
}

const referenceOf = ({ libraryId, projectId }) => ({ libraryId, projectId })
const same = (a, b) => projectReferenceKey(a) === projectReferenceKey(b)

function bindings(rows, view, owner, target) {
  const relevant = row => target ? row.targets.filter(ref => same(ref, target)) : [row]
  const all = rows.flatMap(relevant)
  return rows.map(row => {
    const [declared] = relevant(row)
    return {
      id: row.id, anchorId: row.anchorId, sourceRef: row.sourceRef, default: row.default,
      projectId: owner, targets: row.targets.map(referenceOf),
      get roots() { return declared?.roots },
      get gates() {
        if (!row.authorized) invalid()
        return declarations(view, declared, all)
      },
    }
  })
}

function workIdentity(work, selection) {
  const ids = new Set([selection.anchorId, ...selection.subjects.flatMap(s => [s.workId, ...s.ancestorIds])])
  const chain = [...ids].sort().map(id => {
    const item = work.find(row => row.id === id && !row.tombstone)
    if (!item) invalid()
    return { id, parentId: item.parentId, projectId: item.projectId, kind: item.kind,
      extensions: item.extensions, involvedProjects: item.involvedProjects }
  })
  return canonicalSha256({ chain, keys: workSubjectKeys(work, selection.workIds) })
}

function inventory(entries, approved) {
  return entries.filter(entry => entry.gitRemote && approved.some(ref => same(ref, entry)))
    .map(entry => ({ ...referenceOf(entry), repository: entry.gitRemote, projectPath: entry.projectPath }))
}

// One request can contain many Stories from the same approved initiative.
// Reuse a validated library only while its in-process source proof is live.
// Unsupported volumes or changed files go through full validation again.
async function currentLibrary(expected, batch) {
  const path = expected.library.libraryRoot
  if (batch?.source === expected && batch.proof()) return expected
  const proof = batch && await sourceProof({ libraryPath: path, entry: { projectPath: path } }, deviceHome()).catch(() => null)
  const source = await validateWorkspace(path)
  if (source.headEventHash !== expected.headEventHash || source.metadata.workspaceId !== expected.metadata.workspaceId ||
      source.version !== expected.version) stale()
  if (proof?.()) Object.assign(batch, { source: expected, proof })
  return expected
}

async function targetContexts(state, input) {
  const workId = input.workIds[0]
  const { batch } = input
  if (!batch?.contexts) {
    const { contexts } = await workProjectContexts(state, workId)
    if (batch) batch.contexts = contexts
    return contexts
  }
  // The context is project-local. Its handoff, including inherited content,
  // must still be generated for this Story and revision.
  const workContent = workContentContext(state, workId)
  const work = { workId, workRevision: workContent.workRevision, workContent }
  return batch.contexts.map(context => ({ ...context, handoff: projectTargetHandoff(work, context) }))
}

async function components(state, input, rows, owner) {
  const native = scopedWorkspaceState(state, owner)
  const reference = { libraryId: state.metadata.workspaceId, projectId: owner }
  const entries = (await readRegistry()).entries
  const args = { ...reference, work: input.work, workIds: input.workIds, release: input.release,
    minutes: input.batch?.minutes ?? minutesView(state, 'valid').filter(record => record.decidedBy?.some(id => id.startsWith('owner:'))) }
  // No repository discovery or gate digest may precede this selection.
  const involvedProjects = input.workIds.length
    ? input.work.find(item => item.id === input.workIds[0])?.involvedProjects?.targets
    : rows.find(row => row.default)?.targets
  const selection = selectGateScope({ ...args, scopes: bindings(rows, native, owner),
    candidates: inventory(entries, [reference, ...involvedProjects ?? []]) })
  const row = rows.find(row => row.id === selection.id)
  explicitBindings(native, row, selection.subjects)
  const allowed = [reference, ...selection.targets]
  for (const root of selection.roots)
    if (!inventory(entries, allowed).some(entry => entry.projectPath === root.projectPath && entry.repository === root.repository))
      refuse('GATES_REPOSITORY_MISMATCH', 'Register each candidate for its approved project.')
  const parts = [{ reference, selection, view: native, binding: row, source: state, batch: input.batch }]
  if (!input.workIds.length) return parts

  const involved = selection.targets.filter(ref => !same(ref, reference))
  if (!involved.length) return parts
  const contexts = await targetContexts(state, input)
  for (const target of involved) {
    const binding = row.targets.find(ref => same(ref, target))
    const context = profileContext(contexts.find(entry => same(entry.reference, target)), binding)
    if (!context?.readiness?.gates?.ready || !context.libraryPath || !context.handoff)
      missing({ ...target, reason: context?.status ?? 'target-unavailable' })
    const registered = await registeredProjectSnapshot(target, { current: state })
    if (!registered.state || !same(registered.reference, target)) missing(target)
    const source = binding.profile ? await currentLibrary(registered.state, input.batch) : await validateWorkspace(context.libraryPath)
    if (source.metadata.workspaceId !== target.libraryId || source.version !== context.version ||
        source.headEventHash !== registered.state.headEventHash || registered.root !== context.libraryPath)
      refuse('GATES_TARGET_CHANGED', 'Resolve the target library and project again.')
    const view = scopedWorkspaceState(source, target.projectId)
    // The owner has already checked every explicit inherited name. The
    // native involved-project path evaluates only names declared there.
    explicitBindings(view, binding, selection.subjects)
    const names = new Set(binding.gates.map(nameOf))
    const work = args.work.map(item => {
      const gates = workGates(item)
      if (gates.every(name => names.has(name))) return item
      const extensions = { ...item.extensions }
      const value = gates.filter(name => names.has(name))
      if (value.length) extensions[WORK_GATES_KEY] = { required: false, value }
      else delete extensions[WORK_GATES_KEY]
      return { ...item, extensions }
    })
    const selected = selectGateScope({ ...args, work, scopes: bindings(rows, view, owner, target),
      candidates: inventory(registered.entries, [target]) })
    parts.push({ reference: target, selection: { ...selected, ...target }, view, binding, source, context, batch: input.batch })
  }
  return parts
}

function stale() {
  refuse('GATES_SCOPE_CHANGED', 'Re-plan and run the exact scope after the work, configuration and candidate have settled.')
}

// git diff does not report all tracked changes under assume-unchanged or
// sparse checkouts. Read each verified checkout's actual source paths,
// including untracked inputs, and also bind staged objects and index flags.
async function checkoutDigest(directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const gitDigest = (...args) => createHash('sha256').update(execFileSync('git',
    ['--no-optional-locks', '-C', directory, ...args],
    { env, timeout: localProbeTimeout(30_000), maxBuffer: RUNTIME_CAPACITY.bufferBytes, stdio: ['ignore', 'pipe', 'ignore'] })).digest('hex')
  const index = gitDigest('ls-files', '-v', '--stage', '-z')
  const staged = gitDigest('diff', '--cached', '--raw', '--ita-invisible-in-index', '--no-ext-diff', '--no-abbrev', '-z', 'HEAD')
  const paths = gateSourcePaths(directory)
  if (!paths) stale()
  const files = []
  for (const name of paths) {
    const path = resolve(directory, name)
    if (path === directory || !pathIsInside(directory, path) || name.includes('\ufffd')) stale()
    let stat
    try {
      stat = await lstat(path)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      files.push([name, null])
      continue
    }
    if (!stat.isFile() || await realpath(path) !== path) stale()
    files.push([name, stat.mode, await gateFileSha256(path)])
  }
  return canonicalSha256({ index, staged, files })
}

async function sourceSnapshot(verified, plan, resolution) {
  const { treeDigest } = await gateTreeState(plan.projectRoot, plan.roots, resolution)
  const sources = new Map()
  for (const { projectPath } of verified) {
    if (!sources.has(projectPath)) {
      try {
        sources.set(projectPath, await checkoutDigest(projectPath))
      } catch {
        stale()
      }
    }
  }
  const sourceDigest = canonicalSha256(verified.map(({ root, projectPath }) => [root, sources.get(projectPath)]))
  return { treeDigest, sourceDigest, snapshot: canonicalSha256({ verified, treeDigest, sourceDigest }) }
}

function currentCandidates(part, projectRoot, entries) {
  const { reference, selection, source, binding } = part
  const approved = [reference, ...selection.targets]
  if (binding.profile) {
    const registered = entries.filter(entry => approved.some(ref => same(ref, entry)))
    if (registeredRoot(part, registered) !== projectRoot ||
        registered.some(entry => entry.libraryPath !== source.library.libraryRoot))
      refuse('GATES_PROJECT_UNKNOWN', 'Use the exact registered project and library for this candidate.', reference)
  }
  return inventory(entries, approved)
}

// The coordination project can itself have several registrations. A root
// must account for every selected worktree at its approved relative path,
// including during transitions without an explicit --project.
function registeredRoot({ reference, selection }, entries) {
  const matches = entries.filter(entry => same(reference, entry) &&
    selection.roots.every(root => resolve(entry.projectPath, root.root) === root.projectPath))
  if (matches.length !== 1)
    refuse('GATES_PROJECT_UNKNOWN', 'Register one owning directory containing the exact approved roots.', reference)
  return matches[0].projectPath
}

async function preparePart(part, input) {
  const { selection, reference, context, binding, view } = part
  const { roots, gates, release, workIds, subjects } = selection
  const repositoryBound = gates.filter(gate => gate.enabled).every(gate => gate.repository !== undefined)
  let project = input.project
  if (context) project = repositoryBound ? roots[0].projectPath : roots.find(root => root.root === '.')?.projectPath
  if (binding.profile && project === undefined) project = registeredRoot(part, (await readRegistry()).entries)
  const library = gateView(view, gates)
  const projectRoot = await input.gatesProjectRoot(reference.libraryId, project, reference.projectId, library)
  const candidates = binding.profile && currentCandidates(part, projectRoot, (await readRegistry()).entries)
  const verified = await verifyGateRoots(selection, { projectRoot, candidates })
  const resolution = { ...reference, rootBindings: gateRootBindings(gates.filter(gate => gate.enabled)) }
  const baseByRoot = Object.create(null)
  for (const { root } of roots) {
    const { base } = binding.roots.find(candidate => candidate.root === root)
    const directory = await resolveGateRoot(await realpath(projectRoot), root, gateRootBinding(resolution.rootBindings, root), resolution)
    const supplied = Object.hasOwn(input.baseByRoot ?? {}, root) ? input.baseByRoot[root] : input.base
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(base) || gateBaseCommit(directory, base) !== base ||
        (supplied !== undefined && (typeof supplied !== 'string' || gateBaseCommit(directory, supplied) !== base)))
      refuse('GATES_BASE_INVALID', 'Use the approved immutable baseline for each selected root.', { root })
    baseByRoot[root] = base
  }
  const plan = await planGates({ ...reference, projectRoot, gates, workIds, release, subjects,
    ...release ? {} : { base: Object.values(baseByRoot)[0], baseByRoot: { ...baseByRoot } },
    subjectKeys: workSubjectKeys(input.work, workIds) })
  if (!plan.gates.length || plan.unknownGates?.length) missing(reference)
  const { treeDigest, sourceDigest, snapshot } = await sourceSnapshot(verified, plan, resolution)
  const source = { gates, verified, baseByRoot: { ...baseByRoot }, treeDigest, sourceDigest, plan,
    settings: context?.settings ?? view.settings, config: view.configRecords.filter(row =>
      row.collection !== 'gate' && row.key !== 'gate.scopes' && !(row.collection === 'variable' && row.key.startsWith('gate.profile.'))) }
  const handoff = context && { ...context.handoff, projectRoot,
    repository: context.repositoryContexts.find(repo => repo.projectPath === projectRoot)?.binding ?? null }
  const identities = verified.map(({ root, repository, head, branch, libraryId, projectId, projectPath, clean }) =>
    ({ root, repository, head, branch, base: baseByRoot[root], ...clean && { libraryId, projectId, projectPath, clean } }))
  const evidence = { ...reference, digest: canonicalSha256(source), treeDigest, sourceDigest,
    declarationsDigest: plan.declarationsDigest, candidates: identities,
    ...binding.profile && { profileRef: binding.mapRef, profileDigest: canonicalSha256(binding.profile) } }
  return { ...part, plan, library, resolution, snapshot, evidence, handoff }
}

async function recheck(parts, beforeCommand = false) {
  const entries = (await readRegistry()).entries
  const checked = new Set()
  for (const part of parts) {
    const { selection, plan, resolution, source } = part
    const path = source.library.libraryRoot
    if (!checked.has(path)) {
      await currentLibrary(source, part.batch)
      checked.add(path)
    }
    const candidates = currentCandidates(part, plan.projectRoot, entries)
    if (!part.binding.profile) for (const root of selection.roots) {
      const matches = candidates.filter(e => e.repository === root.repository)
      if (matches.length !== 1 || matches[0].projectPath !== root.projectPath) stale()
    }
    const verified = await verifyGateRoots(selection, { projectRoot: plan.projectRoot, candidates })
    if (!beforeCommand && (await sourceSnapshot(verified, plan, resolution)).snapshot !== part.snapshot) stale()
  }
}

async function prepare(state, input, rows, owner, initial) {
  const workId = input.workIds[0]
  const key = { libraryId: state.metadata.workspaceId, projectId: owner, workId: workId ?? null }
  const previous = input.assertDoneGates && await readCheckpoint(key)
  const chosen = previous?.release ? await components(state, { ...input, release: true }, rows, owner) : initial
  if (input.baseByRoot !== undefined && (!input.baseByRoot || Array.isArray(input.baseByRoot) ||
      typeof input.baseByRoot !== 'object' || Object.keys(input.baseByRoot).some(root =>
        !chosen.some(part => part.selection.roots.some(item => item.root === root)))))
    refuse('GATES_BASE_INVALID', 'Name only roots in the selected scope.')
  const parts = []
  for (const item of chosen) parts.push(await preparePart(item, input))
  const { selection } = parts[0]
  const workDigest = workIdentity(input.work, selection)
  if (input.preview && workIdentity(input.preview, selection) !== workDigest) stale()
  const binding = { mapRef: parts[0].binding.mapRef, id: selection.id, anchorId: selection.anchorId, sourceRef: selection.sourceRef,
    workDigest, components: parts.map(part => part.evidence) }
  const digest = canonicalSha256(binding)
  if (previous && (previous.digest !== digest || previous.runs.length !== parts.length)) stale()
  return { key, previous, parts, binding: { ...binding, digest } }
}

// A batch is one native run, not a cache hit for commands run under a
// different Story. Both projects must approve project-level commands.
// Require complete applicability, including the exact paths, argv, order,
// modes and baselines, before allowing any process to start.
function equivalentPlan(plan) {
  const { workIds, subjectKeys, gates, ...rest } = plan
  return canonicalJson({ ...rest, gates: gates.map(({ matchedWorkIds, ...gate }) => {
    if (gate.reuse || canonicalJson(matchedWorkIds) !== canonicalJson(workIds)) stale()
    return gate
  }) })
}

async function prepareBatch(state, input, rows, owner, all) {
  const aggregate = await prepare(state, input, rows, owner, all)
  const ids = all[0].selection.workIds
  if (ids.length < 2 || aggregate.parts.some(part => part.binding.profile?.batch !== 'shared-run-v1') ||
      ids.some(id => !input.work.some(row => row.id === id && !row.tombstone && row.kind === 'Story'))) stale()
  const members = []
  for (const id of ids) {
    const single = { ...input, workIds: [id] }
    const member = await prepare(state, single, rows, owner, await components(state, single, rows, owner))
    if (member.parts.length !== aggregate.parts.length) stale()
    for (const [index, part] of member.parts.entries()) {
      const shared = aggregate.parts[index]
      if (!same(part.reference, shared.reference) || part.snapshot !== shared.snapshot ||
          part.evidence.profileDigest !== shared.evidence.profileDigest ||
          equivalentPlan(part.plan) !== equivalentPlan(shared.plan)) stale()
    }
    members.push(member)
  }
  const batch = { schemaVersion: 'einzbern.shared-gate-run.v1', aggregate: aggregate.binding.digest,
    members: members.map(({ key, binding }) => ({ workId: key.workId, digest: binding.digest })) }
  return { ...aggregate, batch, members }
}

// Rebuild the entire group even when only one member is being closed.
// A changed sibling binding must not be able to authorize this Story.
async function validateBatch(state, input, rows, owner, previous) {
  const batch = previous.runs[0]?.batch
  if (!input.batch || !Array.isArray(batch?.members) || batch.members.length > state.work.length ||
      previous.runs.some(run => canonicalJson(run.batch ?? null) !== canonicalJson(batch))) stale()
  const digest = canonicalSha256(batch)
  if (input.batch.validated === digest) return
  const workIds = batch.members.map(member => member?.workId)
  if (workIds.some(id => typeof id !== 'string')) stale()
  const group = { ...input, workIds, release: previous.release, assertDoneGates: undefined }
  const map = await gateProfile(state, group)
  if (map?.owner !== owner || canonicalJson(map.rows) !== canonicalJson(rows)) stale()
  const prepared = await prepareBatch(state, group, rows, owner, await components(state, group, rows, owner))
  if (canonicalSha256(prepared.batch) !== digest) stale()
  input.batch.validated = digest
}

async function operation(state, input, rows, owner, initial, shared) {
  const { key, previous, parts, binding, batch, members } = shared ?? await prepare(state, input, rows, owner, initial)
  const { workId } = key
  const { selection } = parts[0]
  if (previous?.runs.some(run => run.batch)) await validateBatch(state, input, rows, owner, previous)
  const digest = batch ? canonicalSha256(batch) : binding.digest
  const recipients = members ?? [{ key, binding }]
  if (input.execute && workId) for (const recipient of recipients) await checkpoint(recipient.key, { pending: true })
  const output = []
  for (const [index, part] of parts.entries()) {
    const { reference, library, handoff } = part
    const gateScope = canonicalSha256({ digest, reference })
    const plan = { ...part.plan, gateScope }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|INDEX_FILE|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|NAMESPACE)$/u.test(name)))
    if (handoff) env.EINZBERN_PROJECT_CONTEXT = canonicalJson(batch
      ? { schemaVersion: 'einzbern.gate-batch-context.v1', reference, workIds: plan.workIds }
      : handoff)
    const options = { ...reference, env }
    if (part.binding.profile) options.verifyScope = async (root, cwd) => {
      if (part.selection.roots.find(item => item.root === root)?.projectPath !== cwd) stale()
      await recheck(parts, true)
    }
    const common = { ...reference, projectRoot: plan.projectRoot, workIds: plan.workIds, gateScope,
      ...handoff && !previous ? { reference, workId, workRevision: handoff.workRevision, handoff } : {} }
    if (previous) {
      const run = await checkedRun(previous.runs[index], gateScope, reference, plan)
      const verdict = await input.assertDoneGates({
        projectRoot: plan.projectRoot, library: { ...library, work: input.work }, workIds: plan.workIds,
        configurationProjectId: reference.projectId, involvedScope: run.involvedScope, gateScope: run.involvedScope, env: options.env,
      })
      if (!verdict.checked || verdict.runId !== run.runId || run.reds.length)
        refuse('WORK_DONE_GATES_NOT_COVERED', 'Supply one complete, current, green run for each selected project.')
      output.push({ ...common, ...verdict })
    } else if (input.execute) {
      if (index) await recheck(parts)
      const { run, recordPath } = await input.executeRun(plan, { ...options, at: input.at, involvedScope: gateScope })
      output.push({ ...common, ok: !run.reds.length, reds: run.reds, run, recordPath,
        requiredReds: run.gates.filter(gate => gate.required && !gate.ok).map(gate => gate.name) })
    } else {
      output.push({ ...common, ok: true, plan, ...await input.verificationPlanFields(plan, options) })
    }
  }
  if (input.execute || previous) await recheck(parts)
  // Only publish reusable receipts after every component and the full
  // candidate have been rechecked. A process may have modified a sibling root.
  if (input.execute) {
    const runs = []
    for (const result of output) runs.push(await recordReceipt(result.run))
    const proofs = batch ? runs.map(run => ({ ...run, batch })) : runs
    if (workId) for (const recipient of recipients)
      await checkpoint(recipient.key, { digest: recipient.binding.digest, release: selection.release, runs: proofs })
  }
  return { binding, output }
}

export async function scopedGates(state, options) {
  const input = { work: state.work, release: false, ...options }
  const profile = await gateProfile(state, input)
  const map = profile ?? await mapping(state, input)
  if (!map) return null
  if (profile) input.batch = { minutes: profile.minutes }
  if (!input.assertDoneGates && !input.release && !input.base)
    refuse('GATES_BASE_REQUIRED', 'Supply an explicit Git base or request a release plan.')
  const { owner, rows } = map
  const all = await components(state, input, rows, owner)
  // Validate the whole group first. A run for several Stories must also
  // support later individual transitions and vice versa.
  const groups = []
  if (input.execute && all[0].selection.workIds.length > 1 && rows[0].profile?.batch === 'shared-run-v1') {
    const shared = await prepareBatch(state, input, rows, owner, all)
    const { output } = await operation(state, input, rows, owner, all, shared)
    for (const { key, binding, parts } of shared.members) {
      groups.push({ binding, output: parts.map(({ reference, plan, handoff }, index) => ({
        ...output[index], workIds: plan.workIds, gateScope: canonicalSha256({ digest: binding.digest, reference }),
        ...handoff && { workId: key.workId, workRevision: handoff.workRevision, handoff },
      })) })
    }
  } else for (const id of all[0].selection.workIds.length ? all[0].selection.workIds : [null]) {
    const single = { ...input, workIds: id ? [id] : [] }
    const selected = input.workIds.length > 1 ? await components(state, single, rows, owner) : all
    groups.push(await operation(state, single, rows, owner, selected))
  }
  const bindings = groups.map(group => group.binding)
  const results = groups.flatMap(group => group.output)
  if (input.assertDoneGates) return { ...results[0], scopes: bindings, targets: results }
  const common = { reasonCode: input.execute ? 'GATES_RUN_COMPLETED' : 'GATES_PLAN_READY',
    workspaceId: state.metadata.workspaceId, version: state.version, headEventHash: state.headEventHash,
    scopes: bindings, ok: results.every(row => row.ok) }
  if (!input.workIds.length) return { ...common, ...(results[0].plan ?? {}), ...results[0] }
  return { ...common, library: groups.map(group => group.output[0]), targets: groups.flatMap(group => group.output.slice(1)) }
}
