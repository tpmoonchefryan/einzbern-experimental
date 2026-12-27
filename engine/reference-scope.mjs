// SPDX-License-Identifier: Apache-2.0
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { bindingFor, confirmScope, sourceProof } from './identity.mjs'
import { requireValue } from '../runtime/contract.mjs'

// A single CLI invocation only. The caller is the existing reference reader,
// not the socket service. No bodies, options, privileges or state leave it.
export async function referenceScope(workspace) {
  const device = join(homedir(), '.einzbern')
  if (!workspace || process.env.EMX_NATIVE_RECALL === '1' ||
      (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) ||
      existsSync(join(device, 'user-disabled'))) return
  const request = { cwd: process.cwd(), workspace }
  let binding, proof
  try {
    binding = await bindingFor(request)
    proof = await sourceProof(binding, device)
  } catch {
    // Unsupported volumes and explicit off-project reads use the entire
    // original reader. They do not share a materialization.
    return
  }
  return async state => {
    try {
      requireValue(state.metadata.workspaceId === binding.libraryId && state.headEventHash &&
        !state.library?.rejectedEvents?.length, 'unverified_library')
      await confirmScope(request, undefined, binding, proof, device)
      requireValue(!existsSync(join(device, 'user-disabled')), 'snapshot_changed')
    } catch (error) {
      const code = ['unverified_library', 'snapshot_changed', 'scope_mismatch'].includes(error.message)
        ? error.message : 'snapshot_changed'
      throw Object.assign(Error(code), { reasonCode: 'WORKSPACE_INPUT_INVALID' })
    }
    if (process.env.EMX_DIAGNOSTIC === '1')
      process.stderr.write('{"slot":"reference","route":"validated_workspace"}\n')
  }
}
