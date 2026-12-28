// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util'
import { materializeWorkspace } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'
import { effectiveProjectState } from '../.baselines/einzbern/dist/build/packages/core/src/project-state-read.js'
import { projectLineage } from '../.baselines/einzbern/dist/build/packages/core/src/project-scope.js'
import { isVariableName, looksSecretShaped } from '../.baselines/einzbern/dist/build/packages/core/src/variables.js'
import { requireValue } from '../runtime/contract.mjs'

// Native local read, like variable-list. Never use this projection for export.
// Index only the requested key in the target ancestry. A removal can restore
// an inherited value, so its provenance is separate from the effective value.
export async function variableAtHead(state, { projectId, name }) {
  requireValue(isVariableName(name), 'VARIABLE_NAME_INVALID')
  const scoped = await effectiveProjectState(state, projectId)
  const scopes = [...projectLineage(state, projectId).map(p => p.id), undefined]
  const matches = record => record?.collection === 'variable' && record.key === name
  const rejected = new Set(state.library?.rejectedEvents.map(row => row.eventId))
  const latest = new Map()
  for (const event of state.events) {
    const { operation, record } = event.payload
    if ((operation === 'config.record.set' || operation === 'config.record.removed') &&
        matches(record) && scopes.includes(record.projectId) && !rejected.has(event.id)) {
      latest.delete(record.projectId)
      latest.set(record.projectId, event)
    }
  }
  const removed = event => event?.payload.operation === 'config.record.removed'
  const local = latest.get(projectId)
  const base = {
    schemaVersion: 'einzbern.variable-query.v1', workspaceId: state.metadata.workspaceId,
    projectId: projectId ?? null, name, version: state.version, headEventHash: state.headEventHash,
    localStatus: !local ? 'unconfigured' : removed(local) ? 'withdrawn' : 'configured',
    localEventId: local?.id ?? null
  }
  const source = scoped.configSources[JSON.stringify(['variable', name])]
  const conflict = { ...base, status: 'conflict' }
  const rows = state.configRecords.filter(matches)
  for (const scope of scopes) {
    const event = latest.get(scope)
    const candidates = rows.filter(row => row.projectId === scope)
    if (!candidates.length && (!event || removed(event))) continue
    if (!event || removed(event) || candidates.length !== 1 ||
        !isDeepStrictEqual(candidates[0].value, event.payload.record.value) ||
        source?.projectId !== (scope ?? null)) return conflict
    const { value, type, description } = candidates[0].value
    const provenance = { ...base, source, eventId: event.id }
    if (looksSecretShaped(value) || looksSecretShaped(description)) return { ...provenance, status: 'withheld' }
    return { ...provenance, status: 'configured', value, type, description }
  }
  if (source) return conflict
  // The last removal ended applicability. An earlier local removal may
  // have merely exposed a fallback that was subsequently withdrawn.
  if (latest.size) {
    const [scope, event] = [...latest].at(-1)
    return { ...base, status: 'withdrawn', eventId: event.id,
      source: { kind: scope === undefined ? 'library' : 'project', projectId: scope ?? null, inherited: scope !== projectId } }
  }
  return { ...base, status: 'unconfigured', source: null }
}

export async function queryVariable({ workspace, projectId, name }) {
  requireValue(typeof workspace === 'string' && workspace.trim(), 'workspace_required')
  return variableAtHead(await materializeWorkspace(workspace), { projectId, name })
}
