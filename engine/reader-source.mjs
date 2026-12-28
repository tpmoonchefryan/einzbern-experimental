// SPDX-License-Identifier: Apache-2.0
import { setImmediate } from 'node:timers/promises'
import { serialize } from 'node:v8'
import { readGenerationSource } from './generation.mjs'
import { sourceProof } from './identity.mjs'
import { requireValue } from '../runtime/contract.mjs'

// Charge the retained snapshot, not all files in the library (which can
// include archives and artifacts). Count large collections in small chunks.
// Candidate indexes and each group's bounded record LRU are separate.
export const sourceBudget = 256 * 1024 * 1024

async function compact(snapshot) {
  const { state } = snapshot.source
  // This freshly verified authority is private to the resident. Keep the
  // original root-bound token and the complete stream position evidence
  // used by knowledge-core's chainHolds. No reader replays event payloads.
  const events = state.events.map(({ streamId, sequence, eventHash }) => ({ streamId, sequence, eventHash }))
  Object.defineProperty(state, 'events', { value:events, enumerable:true })
  let bytes = 0
  let since = performance.now()
  for (const collection of [state, { all:snapshot.all, user:snapshot.user }]) {
    for (const key of Object.keys(collection)) {
      const value = collection[key]
      bytes += Buffer.byteLength(key)
      if (!Array.isArray(value)) bytes += serialize(value).length
      else for (let n = 0; n < value.length; n += 128) {
        bytes += serialize(value.slice(n, n + 128)).length
        if (performance.now() - since >= 10) {
          await setImmediate()
          since = performance.now()
        }
      }
      requireValue(bytes <= sourceBudget, 'source_capacity')
    }
  }
  return bytes
}

// Share only in-flight validation. The library LRU owns successful results,
// so neither an abandoned request nor a failed proof pins an old authority.
export function sourceLoader(device) {
  const builds = new Map()
  async function build(req, root) {
    const start = performance.now()
    const binding = { libraryId:req.workspaceId, libraryPath:root, entry:{ projectPath:root } }
    const proof = await sourceProof(binding, device)
    requireValue(proof.key === req.epoch && proof(), 'snapshot_changed')
    const snapshot = await readGenerationSource(binding, device, new Date().toISOString(), proof)
    snapshot.bytes = await compact(snapshot)
    requireValue(Date.now() <= snapshot.expires && proof(), 'snapshot_changed')
    snapshot.loadMs = performance.now() - start
    return snapshot
  }
  return (req, root) => {
    const key = JSON.stringify([root, req.workspaceId, req.epoch])
    if (!builds.has(key)) builds.set(key, build(req, root).finally(() => builds.delete(key)))
    return builds.get(key)
  }
}
