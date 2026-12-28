// SPDX-License-Identifier: Apache-2.0
import { homedir } from 'node:os'
import { join } from 'node:path'
import { verifyBatch, withFacts } from '../engine/inline-facts.mjs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'
import { safeReason } from './recovery.mjs'

function diagnostic(fields) {
  if (process.env.EMX_DIAGNOSTIC === '1')
    process.stderr.write(JSON.stringify({ slot:'reference', ...fields }) + '\n')
}

// The CLI owns argument validation, scoped governance, output and observation.
// A missing or unsuitable resident hands back the *whole* request. Never
// splice a subset of a socket response into a separately validated workspace.
export async function readResident({ workspace, at, refs, full, cwd = process.cwd(), project }) {
  if (process.env.EMX_NATIVE_RECALL === '1' || !workspace || !Array.isArray(refs) || !refs.length ||
      refs.length > 64 || typeof full !== 'boolean' || !(Math.abs(Date.now() - Date.parse(at)) < 30000)) return
  try {
    const { hosted } = await import('./bridge.mjs')
    const { response, diagnostic:info } = await hosted({ slot:'read', host:'cli',
      cwd, project, workspace, at, refs, full })
    verifyBatch(response, refs, full)
    const { elapsedMs, attempts, service_ms, body_ms } = info
    diagnostic({ route:'resident', elapsedMs, attempts, service_ms, body_ms, count:refs.length })
    return response
  } catch (error) {
    const reason = safeReason(error)
    const attempts = error.diagnostic?.attempts
    if (reason === 'snapshot_changed' || error.diagnostic?.retries?.includes('snapshot_changed')) {
      diagnostic({ route:'error', reason:'snapshot_changed', attempts })
      throw Object.assign(new ReplayError('snapshot_changed. Repeat recall with a fresh --at before reading.'),
        { reasonCode:'RECALL_SNAPSHOT_CHANGED' })
    }
    diagnostic({ route:'native', reason, attempts })
  }
}

// The standalone model can select different refs from the native control.
// Keep rules and shadow replies intact. Bind the additional batch to the
// original --cwd, including in a long-lived "serve --live" process.
export async function completeLive(library, cwd, output) {
  const { trace, response } = output
  if (trace.slot !== 'R' || trace.applied_mode === 'rules' || !response.references?.length) return output
  const start = performance.now()
  const request = { cwd, workspace:library.path, project:library.projectId }
  async function readBatch(refs, options) {
    const resident = await readResident({ ...request, ...options, refs })
    if (resident) return resident
    const { bindingFor, sourceProof, confirmScope } = await import('../engine/identity.mjs')
    const { buildGeneration } = await import('../engine/generation.mjs')
    const device = process.env.EINZBERN_HOME || join(homedir(), '.einzbern')
    const binding = await bindingFor(request)
    requireValue(binding.libraryId === library.workspaceId, 'scope_mismatch')
    const proof = await sourceProof(binding, device)
    const generation = await buildGeneration(binding, device, new Date().toISOString(), proof)
    const result = await generation.readBatch(refs, options)
    await confirmScope(request, undefined, binding, proof, device)
    return result
  }
  const delivered = await withFacts({ readBatch }, response, trace.as_of)
  const bytes = Buffer.byteLength(delivered.context.join('\n'))
  return { ...output, response:delivered, result:{ ...output.result, bytes },
    trace:{ ...trace, elapsed_ms:trace.elapsed_ms + (performance.now() - start) } }
}

// Extend the native batch in place using its already-validated state. A
// retired entity or an unrecognised ID must not yield a current fact.
export async function readEntities(state, at, references, records) {
  const { projectKnowledge } = await import('../engine/knowledge-view.mjs')
  const { entityRecord } = await import('../engine/reader-bodies.mjs')
  const { byRef } = projectKnowledge({ workspaceId:state.metadata.workspaceId, head:state.headEventHash,
    at, projects:state.projects, tools:state.tools ?? [] })
  for (const { ref, kind } of references) {
    if (kind !== 'project' && kind !== 'tool') continue
    const row = byRef.get(ref)
    records.set(ref, row?.kind === kind && row.status === 'valid'
      ? { ok:true, revision:row.revision, record:entityRecord(row) }
      : { ok:false, reasonCode:'WORKSPACE_INPUT_INVALID' })
  }
}
