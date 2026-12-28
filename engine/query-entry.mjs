// SPDX-License-Identifier: Apache-2.0
import { parseArgs } from 'node:util'

const flags = {
  'current-query': ['ref', 'object', 'field', 'history', 'at', 'budget', 'as-of'],
  'variable-query': ['name'],
  'work-query': ['query', 'at', 'code-version'],
}

export async function query([verb, ...args]) {
  const options = Object.fromEntries(['workspace', 'project-id', 'head-event-hash', ...flags[verb]]
    .map(name => [name, { type: 'string', multiple: true }]))
  const parsed = parseArgs({ args, options, allowPositionals: false }).values
  const input = Object.create(null)
  for (const [key, values] of Object.entries(parsed)) {
    if (values.length !== 1 || !values[0].trim()) throw Error('invalid_argument')
    input[key] = values[0]
  }
  const { workspace, 'project-id': projectId, 'head-event-hash': expected, ref, object, field } = input
  if (!workspace) throw Error('workspace_required')
  const { validateWorkspace } = await import('../.baselines/einzbern/dist/build/packages/core/src/workspace.js')
  const state = await validateWorkspace(workspace)
  const { headEventHash, version } = state
  if (expected && expected !== headEventHash) throw Error('head_changed')
  const projects = state.projects.filter(p => !p.tombstone)
  if (projectId && !projects.some(p => p.id === projectId)) throw Error('project_unknown')
  if (verb === 'variable-query') {
    const { variableAtHead } = await import('./variable-query.mjs')
    return variableAtHead(state, { projectId, name: input.name })
  }
  const at = input.at ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(at))) throw Error('invalid_time')
  if (verb === 'work-query') {
    if (!input.query) throw Error('query_required')
    const { queryWork } = await import('./work-query.mjs')
    return queryWork(state, { projectId, query: input.query, at, codeVersion: input['code-version'] })
  }
  if (!ref && !(object && field)) throw Error('target_required')
  if (input.history && !['true', 'false'].includes(input.history)) throw Error('invalid_history')
  const budget = Number(input.budget ?? 4096)
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error('invalid_budget')
  const { minutesView } = await import('../.baselines/einzbern/dist/build/packages/core/src/minutes.js')
  const { projectKnowledge } = await import('./knowledge-view.mjs')
  const { deliverDecisions } = await import('./current-decision.mjs')
  const live = new Set(projects.map(p => p.id))
  const minutes = minutesView(state, 'all').filter(m => !m.projectId || live.has(m.projectId))
  const view = projectKnowledge({ workspaceId: state.metadata.workspaceId, head: headEventHash, at, minutes })
  return deliverDecisions({ ...view, version, headEventHash }, [{ ref, object, field, projectId }],
    { at, headEventHash, budget, history: input.history === 'true', asOf: input['as-of'] })
}

export async function runQuery(args) {
  try {
    const payload = JSON.stringify(await query(args))
    const { userDisabled } = await import('../.baselines/einzbern/dist/build/packages/core/src/device-home.js')
    const { assertDeclaredOutputCategory } = await import('../../scripts/reference-guards.mjs')
    if (userDisabled()) throw Error('device_disabled')
    assertDeclaredOutputCategory(args[0], payload)
    process.stdout.write(payload + '\n')
  } catch (error) {
    const reasonCode = /^[a-z0-9_]+$/i.test(error.message) ? error.message : 'QUERY_REFUSED'
    process.stderr.write(JSON.stringify({ ok: false, reasonCode }) + '\n')
    process.exitCode = 1
  }
}
