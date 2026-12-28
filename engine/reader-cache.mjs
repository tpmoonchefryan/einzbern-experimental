// SPDX-License-Identifier: Apache-2.0
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { generationSource, prepare } from './generation.mjs'
import { createBodyReader } from './reader-bodies.mjs'
import { sourceProof } from './identity.mjs'
import { requireValue } from '../runtime/contract.mjs'

function targetsOf(data) {
  const targets = new Map()
  for (const { projectId, header } of data.targets ?? [data]) {
    requireValue(!targets.has(projectId) && header?.workspaceId === data.workspaceId &&
      header.headEventHash && header.headEventHash === data.header.headEventHash &&
      header.version === data.header.version && header.governanceReview?.targetProjectId === projectId &&
      header.governanceReview.reasonCode !== 'GOVERNANCE_INCOMPLETE' &&
      Array.isArray(header.governanceReview.references) && Number.isSafeInteger(header.perPromptBytes) &&
      header.perPromptBytes > 0, 'invalid_projection')
    targets.set(projectId, header)
  }
  requireValue(isDeepStrictEqual(targets.get(data.projectId), data.header), 'invalid_projection')
  return targets
}

// Each resident holds one current snapshot per library. The registry supplies
// the path. A signed request supplies only the target and its independent proof.
// Readers keep their original generation and fail if another replaces it.
export function createReaderCache({ createIndex, published, capacity = 12, bodyOptions,
  device = process.env.EINZBERN_HOME || join(homedir(), '.einzbern') } = {}) {
  requireValue(Number.isSafeInteger(capacity) && capacity > 0, 'invalid_request')
  const libraries = new Map()
  const builds = new Map()
  function get(key, projectId) {
    const entry = libraries.get(key)
    if (!entry) return
    if (projectId === undefined) return entry.gen
    if (!entry.targets.has(projectId)) return
    if (!entry.views.has(projectId)) {
      const header = entry.targets.get(projectId)
      entry.views.set(projectId, { ...entry.gen, header, projectId })
    }
    return entry.views.get(projectId)
  }
  function hit(req, root) {
    const key = req.workspaceId
    const gen = get(key, req.project)
    if (!gen || gen.root !== root || gen.epoch !== req.epoch || !gen.valid()) return
    const entry = libraries.get(key)
    libraries.delete(key)
    libraries.set(key, entry)
    return gen
  }
  function remove(key) {
    libraries.get(key)?.gen.readBatch.dispose()
    libraries.delete(key)
  }
  function publish(req, root, data, proof, source) {
    const start = performance.now()
    const key = req.workspaceId
    const previous = libraries.get(key)?.gen
    requireValue(key && req.epoch && data.workspaceId === key && data.epoch === req.epoch &&
      data.projectId === req.project && data.header?.governanceReview?.targetProjectId === req.project &&
      Array.isArray(data.pool), 'invalid_projection')
    const targets = targetsOf(data)
    const expires = data.expires ?? Infinity
    const accepted = Date.now()
    requireValue(expires >= accepted && (!proof || proof()), 'snapshot_changed')
    const valid = (now = Date.now()) => libraries.get(key)?.gen === gen && accepted <= now && now <= expires
    const gen = prepare({ ...data, root, expires, header: targets.get(req.project), indexScope: key }, valid,
      previous?.root === root ? previous : undefined, { resident: true })
    gen.index = createIndex?.(gen, key)
    // Preparation is synchronous. Until all invariants hold the old pointer
    // stays live, even if a malformed update raises during graph compilation.
    requireValue(Date.now() <= expires && (!proof || proof()), 'snapshot_changed')
    gen.readBatch = createBodyReader(gen, { ...bodyOptions, device, proof, source })
    if (previous) remove(key)
    if (libraries.size >= capacity) remove(libraries.keys().next().value)
    libraries.set(key, { gen, targets, views: new Map([[req.project, gen]]) })
    gen.delta.publishMs = performance.now() - start
    published?.(key, gen)
    return gen
  }
  function lookup(req, root) {
    const existing = hit(req, root)
    if (existing) return existing
    requireValue(req.projection, 'need_projection')
    return publish(req, root, req.projection)
  }
  async function build(req, root) {
    const binding = { libraryId: req.workspaceId, libraryPath: root,
      entry: { projectId: req.project, projectPath: root } }
    const proof = await sourceProof(binding, device)
    requireValue(proof.key === req.epoch && proof(), 'snapshot_changed')
    if (req.projection) return hit(req, root) ?? publish(req, root, req.projection, proof)
    const { data, source, valid } = await generationSource(binding, device, new Date().toISOString(), proof)
    requireValue(valid(), 'snapshot_changed')
    return hit(req, root) ?? publish(req, root, data, proof, source)
  }
  async function resolve(req, root) {
    const existing = hit(req, root)
    if (existing) return existing
    if (req.projection) return build(req, root)
    // Cold R and body requests share one validated materialization and the
    // root-bound authority. Nothing about this handle crosses the socket.
    const key = JSON.stringify([root, req.workspaceId, req.epoch])
    const pending = builds.get(key)
    if (pending) {
      try {
        await pending
      } catch (error) {
        // Another target can have an unsupported configuration or review.
        if (!['governance_incomplete', 'native_settings_required', 'invalid_budget'].includes(error.message)) throw error
      }
      const shared = hit(req, root)
      if (shared) return shared
      // Different role visibility requires a separate, verified projection.
      return build(req, root)
    }
    const request = build(req, root).finally(() => builds.delete(key))
    builds.set(key, request)
    const gen = await request
    requireValue(gen.valid(), 'snapshot_changed')
    return gen
  }
  function* entries() {
    for (const [key, entry] of libraries) yield [key, entry.gen]
  }
  return { lookup, resolve, get, entries, [Symbol.iterator]: entries }
}
