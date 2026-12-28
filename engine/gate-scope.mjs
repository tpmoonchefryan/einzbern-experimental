// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { checkGateDeclaration, isGateName } from '../.baselines/einzbern/dist/build/packages/core/src/gates-config.js'
import { gateAppliesTo, gateGitHistory, gateRootBindings, gateRootKey, resolveGateRoot } from '../.baselines/einzbern/dist/build/packages/core/src/gates-plan.js'
import { normalizeInvolvedProjects, projectReference, projectReferenceKey } from '../.baselines/einzbern/dist/build/packages/core/src/involved-projects.js'
import { localProbeTimeout } from '../.baselines/einzbern/dist/build/packages/core/src/io-policy.js'
import { parseDecisionAddress } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { pathIsInside } from '../.baselines/einzbern/dist/build/packages/core/src/path-containment.js'
import { normalizeGitRemote } from '../.baselines/einzbern/dist/build/packages/core/src/registry.js'
import { workContent } from '../.baselines/einzbern/dist/build/packages/core/src/work-content.js'
import { workGates } from '../.baselines/einzbern/dist/build/packages/core/src/work-gates.js'
import { compareCanonicalText } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

function refuse(reasonCode, remedy, details = {}) {
  throw Object.assign(new Error(remedy), { reasonCode, details: { ...details, remedy } })
}

function frozen(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) frozen(item)
    Object.freeze(value)
  }
  return value
}

function chainOf(index, workId, projectId) {
  const chain = []
  const seen = new Set()
  if (workId === null) refuse('GATES_SCOPE_WORK_INVALID', 'Identify a live work record for this scope.')
  for (let id = workId; id !== null;) {
    const record = index.get(id)
    if (!record || record.tombstone || seen.has(id) || !/^work:[a-f0-9]{24}$/u.test(id))
      refuse('GATES_SCOPE_WORK_INVALID', 'Refresh the complete live work chain and repair any cycle.', { workId })
    if (record.projectId !== projectId)
      refuse('GATES_PROJECT_MISMATCH', 'Use one owning project for the entire work chain.', { workId })
    seen.add(id)
    chain.push(record)
    id = record.parentId
  }
  return chain
}

function singleScope(matches) {
  if (!matches.length)
    refuse('GATES_SCOPE_UNAVAILABLE', 'Bind the work chain or the workless project default to an approved scope.')
  if (matches.length !== 1)
    refuse('GATES_SCOPE_AMBIGUOUS', 'Resolve conflicting scope bindings before selecting a candidate.')
  return matches[0]
}

function confirmedTargets(relation) {
  try {
    const { state, targets } = normalizeInvolvedProjects(relation)
    if (state !== 'undecided' && targets.length === relation.targets.length) return targets
  } catch (error) {
    if (error.reasonCode !== 'WORKSPACE_INPUT_INVALID') throw error
  }
  refuse('GATES_SCOPE_TARGET_MISMATCH', 'Declare the approved project references for this scope.')
}

function targetsOf(scope, chains) {
  const state = scope.targets?.length ? 'selected' : 'coordination-only'
  const targets = confirmedTargets({ state, targets: scope.targets })
  const expected = targets.map(projectReferenceKey)
  for (const chain of chains) {
    for (const record of chain) {
      const actual = confirmedTargets(record.involvedProjects).map(projectReferenceKey)
      if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i]))
        refuse('GATES_SCOPE_TARGET_MISMATCH', 'Confirm the involved projects throughout the work chain.', { workId: record.id })
    }
  }
  return targets
}

function checkAuthority(scope, minutes, anchor, targets) {
  const address = parseDecisionAddress(scope.sourceRef)
  const sources = address && Array.isArray(minutes)
    ? minutes.filter(row => row?.id === address.minutesId && row.projectId === scope.projectId && !row.tombstone)
    : []
  const source = sources.length === 1 ? sources[0] : undefined
  // minutesView(state, 'valid') omits the status field. An explicit read includes it.
  const decisions = Array.isArray(source?.decisions) ? source.decisions.filter(row => row?.number === address.number) : []
  const decision = decisions.length === 1 ? decisions[0] : undefined
  const linked = (Array.isArray(source?.linkedWorkIds) && source.linkedWorkIds.includes(anchor.id)) ||
    (anchor.extensions && workContent(anchor)?.sources.some(row => row.kind === 'decision' &&
      row.extraction === 'complete' && row.locator === scope.sourceRef))
  const authorized = decision?.targetProjects
  const inScope = authorized === undefined || (Array.isArray(authorized) && targets.length > 0 && targets.every(target =>
    authorized.some(reference => projectReferenceKey(reference) === projectReferenceKey(target))))
  if (!linked || !decision || !inScope || (decision.status !== undefined && decision.status !== 'valid'))
    refuse('GATES_SCOPE_AUTHORITY_INVALID', 'Confirm a current decision linked to this scope and its owning project.',
      { sourceRef: scope.sourceRef, anchorId: anchor.id })
}

function declarations(scope, subjects, release) {
  const names = new Set()
  if (!Array.isArray(scope.gates) || !scope.gates.length)
    refuse('PROJECT_GATE_CONFIGURATION_UNAVAILABLE', 'Supply this scope’s enabled gate declarations.')
  const gates = scope.gates.map(entry => {
    const { name, ...value } = entry ?? {}
    if (!isGateName(name) || names.has(name))
      refuse('GATES_CONFIG_INVALID', 'Supply unique gate names in this scope.')
    names.add(name)
    try {
      return { name, ...checkGateDeclaration(value, name) }
    } catch (error) {
      if (error.reasonCode !== 'GATES_CONFIG_INVALID') throw error
      refuse(error.reasonCode, error.message, error.details)
    }
  })
  const enabled = gates.filter(gate => gate.enabled)
  const eligible = enabled.filter(gate => release || !gate.releaseOnly)
  for (const subject of subjects) {
    const unknown = subject.gates.filter(name => !enabled.some(gate => gate.name === name))
    if (unknown.length)
      refuse('GATES_SCOPE_GATE_UNKNOWN', 'Resolve inherited gate names in this scope.', { gates: unknown })
  }
  if (!eligible.length || subjects.some(subject => !eligible.some(gate => gateAppliesTo(gate, subject.workId, subject))))
    refuse('PROJECT_GATE_CONFIGURATION_UNAVAILABLE', 'Declare applicable gate obligations for every selected work item.')
  return gates
}

function candidateRoots(scope, gates, targets, candidates) {
  const enabled = gates.filter(gate => gate.enabled)
  const keys = new Set(enabled.map(gateRootKey))
  if (!Array.isArray(scope.roots) || keys.size !== scope.roots.length)
    refuse('GATES_SCOPE_ROOTS_INVALID', 'Bind every enabled root, including release-only roots, to its candidate.')
  // Legacy mappings have no project pins and retain the single-checkout rule.
  // Never accept a partially upgraded set of roots as a legacy mapping.
  const pinned = scope.roots.some(row => row && typeof row === 'object' &&
    ('clean' in row || 'libraryId' in row || 'projectId' in row))
  const roots = [...keys].map(root => {
    const matches = scope.roots.filter(entry => entry?.root === root)
    const expected = matches[0]
    if (matches.length !== 1 || typeof expected.repository !== 'string' ||
        !/^[^\s\\/:@?#\u0000-\u001f\u007f]+(?:\/[^\s\\/:@?#\u0000-\u001f\u007f]+)+$/u.test(expected.repository) ||
        expected.repository.split('/').some(part => part === '.' || part === '..') ||
        normalizeGitRemote(expected.repository) !== expected.repository ||
        enabled.some(gate => gateRootKey(gate) === root && gate.repository !== undefined &&
          gate.repository !== expected.repository) ||
        typeof expected.head !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(expected.head) ||
        (expected.branch != null && (typeof expected.branch !== 'string' || !/^refs\/heads\/\S+$/u.test(expected.branch))))
      refuse('GATES_SCOPE_ROOTS_INVALID', 'Bind this root to an exact repository and immutable candidate commit.', { root })
    const { repository, head, branch, libraryId, projectId } = expected
    if (pinned && (expected.clean !== true || !branch ||
        !targets.some(target => target.libraryId === libraryId && target.projectId === projectId)))
      refuse('GATES_SCOPE_ROOTS_INVALID', 'Pin each clean checkout to a branch and an approved involved project.', { root })
    return { root, repository, head, ...(branch === undefined ? {} : { branch }),
      ...pinned ? { libraryId, projectId, clean: true } : {} }
  })
  return roots.map(expected => {
    if (pinned) return { ...expected, projectPath: pinnedCheckout(expected, candidates) }
    const { repository, head, branch } = expected
    const registered = Array.isArray(candidates) ? candidates.filter(entry => entry?.repository === repository) : []
    if (registered.length > 1)
      refuse('GATES_REPOSITORY_AMBIGUOUS', 'Select one authorized checkout for the repository.', { repository })
    const candidate = registered[0]
    if (!candidate || typeof candidate.projectPath !== 'string' || !isAbsolute(candidate.projectPath))
      refuse('GATES_REPOSITORY_MISSING', 'Identify the approved checkout in the local candidate inventory.', { repository })
    if ((candidate.head !== undefined && candidate.head !== head) ||
        (candidate.branch !== undefined && branch !== undefined && candidate.branch !== branch))
      refuse('GATES_CANDIDATE_MISMATCH', 'Refresh the selected checkout and candidate commit.', { repository })
    return { ...expected, projectPath: candidate.projectPath }
  })
}

// Inputs are from the current work library, its valid minutes view, approved
// scope bindings and the device's candidate inventory. They are not CLI overrides.
// Finish choosing and authorizing the scope before probing any of its checkouts.
export function selectGateScope({ libraryId, projectId, work, workIds, release = false, minutes, scopes, candidates }) {
  if (!Array.isArray(scopes) || !scopes.length || !Array.isArray(work) ||
      !Array.isArray(workIds) || typeof release !== 'boolean')
    refuse('GATES_SCOPE_UNAVAILABLE', 'Supply the current project, work and approved scope configuration.')
  const index = new Map()
  for (const record of work) index.set(record.id, index.has(record.id) ? null : record)
  const ids = [...new Set(workIds)].sort()
  const owner = projectId ?? index.get(ids[0])?.projectId
  const chains = ids.map(id => chainOf(index, id, owner))
  const matching = scopes.filter(scope => scope && (owner === undefined || scope.projectId === owner) &&
    (scope.libraryId === undefined || scope.libraryId === libraryId))
  const selected = chains.map(chain => singleScope(matching.filter(scope => chain.some(record => record.id === scope.anchorId))))
  const scope = selected[0] ?? singleScope(matching.filter(row => row.default === true))
  if (selected.some(row => row !== scope))
    refuse('GATES_SCOPE_MIXED', 'Split the batch into separate gate scopes.')
  if (typeof scope.id !== 'string' || !scope.id.trim() || matching.filter(row => row.id === scope.id).length !== 1)
    refuse('GATES_SCOPE_AMBIGUOUS', 'Give each approved scope a distinct identity.')
  try {
    projectReference({ libraryId, projectId: scope.projectId })
  } catch {
    refuse('GATES_PROJECT_UNKNOWN', 'Resolve the owning project in this work library.')
  }
  const anchorChain = chainOf(index, scope.anchorId, scope.projectId)
  const targets = targetsOf(scope, chains.length ? chains : [anchorChain])
  checkAuthority(scope, minutes, anchorChain[0], targets)
  const subjects = chains.map(([record, ...ancestors]) => ({
    workId: record.id,
    ancestorIds: ancestors.map(row => row.id),
    gates: [...new Set([record, ...ancestors].flatMap(workGates))].sort(),
  }))
  const gates = declarations(scope, subjects, release)
  const roots = candidateRoots(scope, gates, targets, candidates)
  return frozen({ id: scope.id, projectId: scope.projectId, libraryId, anchorId: scope.anchorId,
    sourceRef: scope.sourceRef, targets, workIds: ids, release, gates, roots, subjects })
}

// The registry discovery helpers inherit GIT_DIR and GIT_WORK_TREE. A hook
// could otherwise supply a different checkout's remote for this candidate.
function checkoutGit(directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  const timeout = localProbeTimeout()
  return (...args) => execFileSync('git', ['--no-optional-locks', '-C', directory, ...args],
    { env, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/u, '')
}

function checkoutIdentity(directory, pinned = false) {
  const git = checkoutGit(directory)
  try {
    const [top, head, branch] = git('rev-parse', '--show-toplevel',
      ...pinned ? ['HEAD', '--symbolic-full-name', 'HEAD'] : []).split('\n')
    const names = git('remote').split('\n').filter(Boolean)
    const name = names.includes('origin') ? 'origin' : names.sort(compareCanonicalText)[0]
    if (!top || !name) return null
    const repository = normalizeGitRemote(git('remote', 'get-url', name))
    if (!pinned) return { top, repository }
    // An inherited parent checkout or a copied .git pointer is not an
    // independent registered worktree. Check Git's own physical inventory.
    const trees = git('worktree', 'list', '--porcelain', '-z').split('\0\0').map(row => row.split('\0'))
    const matches = trees.filter(([path]) => path === 'worktree ' + directory)
    const reference = branch === 'HEAD' ? 'detached' : 'branch ' + branch
    if (matches.length !== 1 || !matches[0].includes('HEAD ' + head) || !matches[0].includes(reference)) return null
    return { top, repository, head, branch }
  } catch {
    // No verifiable local Git identity. The caller reports the affected root.
  }
  return null
}

function requireClean(projectPath, repository) {
  const git = checkoutGit(projectPath)
  try {
    const changes = git('-c', 'core.fsmonitor=false', '-c', 'core.filemode=true',
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')
    // A clean status alone cannot attest files hidden by skip-worktree or
    // assume-unchanged. The pinned candidate must have a fully visible index.
    const tracked = git('ls-files', '--cached', '-v', '-z').split('\0')
    if (!changes && tracked.every(entry => !entry || entry.startsWith('H '))) return
  } catch {
    refuse('GATES_GIT_UNAVAILABLE', 'Check the complete Git worktree and index before verification.', { repository })
  }
  refuse('GATES_CANDIDATE_DIRTY', 'Restore a clean, fully checked out candidate and its index.', { repository })
}

function pinnedCheckout(expected, candidates) {
  const { libraryId, projectId, repository, head, branch } = expected
  const registered = Array.isArray(candidates) ? candidates.filter(entry => entry?.repository === repository &&
    entry.libraryId === libraryId && entry.projectId === projectId) : []
  if (!registered.length)
    refuse('GATES_REPOSITORY_MISSING', 'Register the repository for its approved project.', { repository, projectId })
  const matches = []
  const paths = new Set()
  for (const entry of registered) {
    const { projectPath } = entry
    if (typeof projectPath !== 'string' || !isAbsolute(projectPath) || resolve(projectPath) !== projectPath)
      refuse('GATES_REPOSITORY_MISMATCH', 'Register a canonical absolute checkout path.', { repository })
    if (paths.has(projectPath))
      refuse('GATES_REPOSITORY_AMBIGUOUS', 'Resolve the duplicate checkout registration.', { repository })
    paths.add(projectPath)
    let physical
    try {
      physical = realpathSync(projectPath)
    } catch {
      refuse('GATES_REPOSITORY_MISSING', 'Restore the registered checkout before resolving this candidate.', { repository })
    }
    const identity = physical === projectPath && checkoutIdentity(projectPath, true)
    if (identity?.top !== projectPath || identity.repository !== repository)
      refuse('GATES_REPOSITORY_MISMATCH', 'Verify each registered worktree root and its remote.', { repository })
    if ((entry.head !== undefined && entry.head !== identity.head) ||
        (entry.branch !== undefined && entry.branch !== identity.branch))
      refuse('GATES_CANDIDATE_MISMATCH', 'Refresh the stale checkout identity in the inventory.', { repository })
    if (identity.head === head && identity.branch === branch) matches.push(projectPath)
  }
  if (!matches.length)
    refuse('GATES_CANDIDATE_MISMATCH', 'Restore the approved commit and branch.', { repository })
  if (matches.length > 1)
    refuse('GATES_REPOSITORY_AMBIGUOUS', 'Resolve multiple registered checkouts of the approved commit and branch.', { repository })
  requireClean(matches[0], repository)
  return matches[0]
}

async function checkedDirectory(project, expected, binding, options) {
  const { root, repository } = expected
  let projectPath
  try {
    projectPath = await realpath(expected.projectPath)
  } catch {
    refuse('GATES_REPOSITORY_MISSING', 'Restore or select the authorized checkout.', { repository })
  }
  let directory
  try {
    directory = await resolveGateRoot(project, root, binding, options)
  } catch (error) {
    if (!error.reasonCode || error.details?.remedy) throw error
    refuse(error.reasonCode, error.message, error.details)
  }
  if (!pathIsInside(projectPath, directory) || resolve(binding ? projectPath : project, binding?.root ?? root) !== directory)
    refuse('GATES_REPOSITORY_MISMATCH', 'Select the approved checkout without redirecting a gate root.', { root, repository })
  return { directory, projectPath }
}

// Resolve the exact same root keys as the native planner, including legacy
// relative roots. A matching remote alone cannot distinguish two worktrees.
export async function verifyGateRoots(selection, { projectRoot, deviceHome, candidates } = {}) {
  const { libraryId, projectId, gates, roots } = selection
  let project
  try {
    project = await realpath(projectRoot)
  } catch {
    refuse('GATES_ROOT_INVALID', 'Select the project directory containing the approved roots.')
  }
  if (roots.some(root => root.clean) && project !== projectRoot)
    refuse('GATES_ROOT_INVALID', 'Use the canonical registered project directory for this candidate.')
  const bindings = gateRootBindings(gates.filter(gate => gate.enabled))
  const verified = []
  for (const expected of roots) {
    const { root, repository } = expected
    const binding = Object.hasOwn(bindings, root) ? bindings[root] : undefined
    const { directory, projectPath } = await checkedDirectory(project, expected, binding, { libraryId, projectId, deviceHome })
    if (expected.clean) {
      // Recompute uniqueness from the current inventory. A second matching
      // worktree or a move to a different checkout invalidates the plan.
      if (directory !== projectPath || projectPath !== expected.projectPath ||
          pinnedCheckout(expected, candidates) !== projectPath)
        refuse('GATES_REPOSITORY_MISMATCH', 'Use the selected registered worktree itself as the command root.', { root, repository })
      verified.push({ ...expected })
      continue
    }
    const identity = checkoutIdentity(directory)
    if (identity?.repository !== repository || await realpath(identity.top) !== projectPath)
      refuse('GATES_REPOSITORY_MISMATCH', 'Verify the worktree, root and remote against the approved candidate.', { root, repository })
    const history = gateGitHistory(directory)
    if (!history || history.head !== expected.head || (expected.branch !== undefined && history.branch !== expected.branch))
      refuse('GATES_CANDIDATE_MISMATCH', 'Restore the approved commit and branch or refresh the candidate binding.', { root, repository })
    verified.push({ root, repository, ...history, projectPath })
  }
  return frozen(verified)
}
