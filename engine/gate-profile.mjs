// SPDX-License-Identifier: Apache-2.0
import { checkGateDeclaration, isGateName, listGates } from '../.baselines/einzbern/dist/build/packages/core/src/gates-config.js'
import { projectReferenceKey } from '../.baselines/einzbern/dist/build/packages/core/src/involved-projects.js'
import { minutesView, parseDecisionAddress } from '../.baselines/einzbern/dist/build/packages/core/src/minutes.js'
import { scopedWorkspaceState } from '../.baselines/einzbern/dist/build/packages/core/src/project-scope.js'
import { workAncestorIds } from '../.baselines/einzbern/dist/build/packages/core/src/work-gates.js'
import { verifyWriteAuthorization } from '../.baselines/einzbern/dist/build/packages/core/src/write-authorization.js'
import { canonicalSha256, compareCanonicalText } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

const prefix = 'gate.profile.'
const schema = 'einzbern.gate-profile.v1'
const common = ['schemaVersion', 'field', 'id', 'anchorId', 'sourceRef', 'nativeDigest', 'gates', 'roots']
const same = (left, right) => projectReferenceKey(left) === projectReferenceKey(right)
const exact = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) &&
  Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key))

function invalid(field, reasonCode = 'GATES_SCOPE_UNAVAILABLE') {
  const remedy = 'Restore the linked, project-local Owner decisions, native declarations and candidate bindings for this initiative.'
  throw Object.assign(new Error(remedy), { reasonCode, details: { field, remedy } })
}

function validGates(gates, roots, native) {
  if (!Array.isArray(gates) || !Array.isArray(roots) || !gates.some(gate => gate?.releaseOnly === false)) return false
  const names = new Set()
  const used = new Set()
  for (const entry of gates) {
    const { name, ...value } = entry ?? {}
    if (!isGateName(name) || names.has(name)) return false
    const gate = checkGateDeclaration(value, name)
    if (!gate.enabled || !gate.required || gate.repository !== undefined) return false
    names.add(name)
    used.add(gate.root)
  }
  // The Owner approves the precise alternative commands against the
  // original table's digest. Do not silently lose an obligation or move
  // an ordinary check to a release-only slot.
  for (const releaseOnly of [false, true]) {
    const required = native.filter(gate => gate.enabled && gate.required && gate.releaseOnly === releaseOnly)
    if (gates.filter(gate => gate.releaseOnly === releaseOnly).length < required.length) return false
  }
  return used.size === roots.length && roots.every(root =>
    exact(root, ['root', 'repository', 'libraryId', 'projectId', 'head', 'branch', 'base', 'clean']) &&
    used.delete(root.root) && root.clean === true && typeof root.branch === 'string' && /^refs\/heads\/\S+$/u.test(root.branch) &&
    [root.head, root.base].every(value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value)))
}

function decisionAt(minutes, ref, projectId) {
  const address = parseDecisionAddress(ref)
  const record = address && minutes.find(item => item.id === address.minutesId && item.projectId === projectId)
  const decision = record?.decisions.find(item => item.number === address.number)
  if (!decision) invalid(ref, 'GATES_SCOPE_AUTHORITY_INVALID')
  return { record, decision }
}

async function readProfile(state, minutes, anchor, projectId, target) {
  const field = prefix + anchor.id.slice(5)
  const rows = state.configRecords.filter(row => row.collection === 'variable' && row.key === field && row.projectId === projectId)
  const variable = rows[0]?.value
  if (rows.length !== 1 || variable.type !== 'string' || !Array.isArray(variable.exports) || variable.exports.length ||
      (target && target.profileRef !== variable.value)) invalid(field)
  const mapRef = variable.value
  const { record, decision } = decisionAt(minutes, mapRef, projectId)
  await verifyWriteAuthorization({ state, decidedIn: mapRef, target: field })
  if (!target && !record.linkedWorkIds.includes(anchor.id)) invalid(field, 'GATES_SCOPE_AUTHORITY_INVALID')
  let profile
  try {
    profile = JSON.parse(decision.text)
  } catch {
    invalid(field)
  }
  const optional = profile?.batch === 'shared-run-v1' ? ['batch'] : []
  if (!exact(profile, [...common, ...optional, target ? 'owner' : 'targets']) || profile.schemaVersion !== schema ||
      profile.field !== field || profile.anchorId !== anchor.id || typeof profile.id !== 'string' || !profile.id.trim() ||
      !parseDecisionAddress(profile.sourceRef)) invalid(field)
  const native = listGates(scopedWorkspaceState(state, projectId)).sort((a, b) => compareCanonicalText(a.name, b.name))
  if (profile.nativeDigest !== canonicalSha256(native) || !validGates(profile.gates, profile.roots, native))
    invalid(field, 'PROJECT_GATE_CONFIGURATION_UNAVAILABLE')
  return { profile, mapRef, decision }
}

function referenceAllowed(decision, target) {
  return !decision.targetProjects || decision.targetProjects.some(ref => same(ref, target))
}

// A profile is an explicitly authorized alternative table for a single
// initiative in a shared library. Its variable names the root work ID so
// other initiatives (and older readers) need not interpret its contents.
export async function gateProfile(state, { work = state.work, workIds, projectId }) {
  if (!workIds.length) return null
  const variables = state.configRecords.filter(row => row.collection === 'variable' && row.key.startsWith(prefix))
  if (!variables.length) return null
  const matches = workIds.map(id => {
    const chain = [id, ...workAncestorIds(work, id)]
    const owner = work.find(item => item.id === id && !item.tombstone)?.projectId
    return chain.filter(key => variables.some(row => row.projectId === owner && row.key === prefix + key.slice(5)))
  })
  if (matches.every(ids => !ids.length)) return null
  const anchorId = matches[0][0]
  if (matches.some(ids => ids.length !== 1 || ids[0] !== anchorId)) invalid('work-id', 'GATES_SCOPE_MIXED')
  const anchor = work.find(item => item.id === anchorId && !item.tombstone)
  if (anchor?.kind !== 'Initiative' || anchor.parentId !== null) invalid('anchorId')
  const owner = anchor.projectId
  const libraryId = state.metadata.workspaceId
  if (projectId !== undefined && projectId !== owner) invalid('project-id', 'GATES_PROJECT_MISMATCH')
  if (state.configRecords.some(row => row.collection === 'variable' && row.key === 'gate.scopes' && row.projectId === owner))
    invalid('gate.scopes', 'GATES_SCOPE_AMBIGUOUS')
  const minutes = minutesView(state, 'valid').filter(row => row.decidedBy?.some(id => id.startsWith('owner:')))
  const source = await readProfile(state, minutes, anchor, owner)
  const { profile } = source
  const { record, decision } = decisionAt(minutes, profile.sourceRef, owner)
  if (!record.linkedWorkIds.includes(anchorId)) invalid('sourceRef', 'GATES_SCOPE_AUTHORITY_INVALID')
  const target = profile.targets?.[0]
  if (!Array.isArray(profile.targets) || profile.targets.length !== 1 ||
      !exact(target, ['libraryId', 'projectId', 'profileRef']) || target.libraryId !== libraryId ||
      target.projectId === owner || !parseDecisionAddress(target.profileRef) ||
      !referenceAllowed(decision, target) || !referenceAllowed(source.decision, target))
    invalid('targets', 'GATES_SCOPE_TARGET_MISMATCH')
  const selected = await readProfile(state, minutes, anchor, target.projectId, target)
  const other = selected.profile
  if (!exact(other.owner, ['libraryId', 'projectId']) || !same(other.owner, { libraryId, projectId: owner }) ||
      !referenceAllowed(selected.decision, target) || other.batch !== profile.batch || other.id !== profile.id || other.sourceRef !== profile.sourceRef)
    invalid('owner', 'GATES_SCOPE_TARGET_MISMATCH')
  if (profile.roots.some(root => !same(root, target)) || other.roots.length !== 1 || other.roots[0].root !== '.' ||
      !same(other.roots[0], target) || !profile.roots.some(root => ['repository', 'head', 'branch', 'base'].every(key =>
        root[key] === other.roots[0][key]))) invalid('roots', 'GATES_SCOPE_ROOTS_INVALID')
  const part = ({ profile, mapRef }) => ({
    mapRef, profile, gates: profile.gates.map(gate => gate.name), roots: profile.roots,
  })
  const row = { ...part(source), id: profile.id, anchorId, sourceRef: profile.sourceRef, authorized: true,
    targets: [{ ...target, ...part(selected) }] }
  return { owner, rows: [row], minutes }
}

export function profileContext(context, binding) {
  if (!binding?.profile || !context?.readiness?.gates) return context
  const missing = context.readiness.gates.missing.filter(key => key !== 'gate.declarations')
  const gates = { missing, ready: !missing.length, profileRef: binding.mapRef }
  const readiness = { ...context.readiness, gates }
  return { ...context, readiness, ...context.handoff && { handoff: { ...context.handoff, readiness } } }
}

// Work-project-context reports declaration readiness only. Git identity,
// applicability and command roots are still verified at planning and execution.
export async function profileTarget(state, workId, context) {
  if (!context.readiness?.gates) return context
  try {
    const match = await gateProfile(state, { workIds: [workId] })
    if (!match) return context
    const binding = match.rows[0].targets.find(row => same(row, context.reference))
    if (!binding || context.version !== state.version) invalid('targets', 'GATES_SCOPE_TARGET_MISMATCH')
    return profileContext(context, binding)
  } catch (error) {
    if (!error.reasonCode) throw error
    const gates = { ready: false, missing: ['gate.declarations'], reasonCode: error.reasonCode }
    return { ...context, readiness: { ...context.readiness, gates } }
  }
}
