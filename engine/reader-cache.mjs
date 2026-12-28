// SPDX-License-Identifier: Apache-2.0
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { prepare, projectGeneration } from './generation.mjs'
import { sourceBudget, sourceLoader } from './reader-source.mjs'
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

// One current epoch per library. A group shares a candidate pool and indexes
// only among independently reviewed targets with identical role visibility.
export function createReaderCache({ createIndex, published, capacity = 12, groupCapacity = 4, bodyOptions,
  device = process.env.EINZBERN_HOME || join(homedir(), '.einzbern') } = {}) {
  requireValue([capacity, groupCapacity].every(n => Number.isSafeInteger(n) && n > 0), 'invalid_request')
  const libraries = new Map()
  const load = sourceLoader(device)
  let sourceBytes = 0

  function find(entry, projectId) {
    if (!entry) return
    for (const group of entry.groups.values()) if (group.targets.has(projectId)) return group
  }
  function get(key, projectId) {
    const entry = libraries.get(key)
    if (projectId === undefined) return entry?.current
    const group = find(entry, projectId)
    if (!group) return
    if (!group.views.has(projectId)) {
      const header = group.targets.get(projectId)
      group.views.set(projectId, { ...group.gen, header, projectId })
    }
    return group.views.get(projectId)
  }
  function matching(req, root) {
    const entry = libraries.get(req.workspaceId)
    if (entry?.root === root && entry.epoch === req.epoch) return entry
  }
  function touch(key, entry, group) {
    libraries.delete(key)
    libraries.set(key, entry)
    entry.groups.delete(group.gen)
    entry.groups.set(group.gen, group)
    entry.current = group.gen
  }
  function hit(req, root) {
    const entry = matching(req, root)
    const group = find(entry, req.project)
    if (!group?.gen.valid()) return
    requireValue(!entry.proof || entry.proof(), 'snapshot_changed')
    touch(req.workspaceId, entry, group)
    return get(req.workspaceId, req.project)
  }
  function retire(entry, gen) {
    entry.groups.delete(gen)
    gen.readBatch.dispose()
  }
  function remove(key) {
    const entry = libraries.get(key)
    for (const gen of entry.groups.keys()) retire(entry, gen)
    sourceBytes -= entry.snapshot?.bytes ?? 0
    entry.snapshot = undefined
    libraries.delete(key)
  }
  function available(entry, now = Date.now()) {
    const snapshot = entry?.snapshot
    return snapshot && Date.parse(snapshot.at) <= now && now <= snapshot.expires
  }
  function retain(entry, snapshot) {
    if (entry.snapshot === snapshot) return
    const { state } = snapshot.source
    requireValue(entry.root === snapshot.root && entry.epoch === snapshot.proof.key &&
      entry.head === state.headEventHash && entry.version === state.version &&
      snapshot.proof() && Date.now() <= snapshot.expires, 'snapshot_changed')
    sourceBytes += snapshot.bytes - (entry.snapshot?.bytes ?? 0)
    entry.snapshot = snapshot
    entry.failure = undefined
    for (const [key, other] of libraries) {
      if (sourceBytes <= sourceBudget) break
      if (other !== entry && other.snapshot) remove(key)
    }
  }

  // A signed warm/W publication contains one group's projection only. Fill
  // the private authority separately, sharing validation with a simultaneous
  // R or body miss. Completion cannot displace a newer head or its indexes.
  function ready(req, root) {
    const entry = matching(req, root)
    requireValue(find(entry, req.project)?.gen.valid(), 'snapshot_changed')
    if (entry.failure) throw entry.failure
    return Boolean(available(entry))
  }
  async function fill(req, root) {
    const entry = matching(req, root)
    const gen = get(req.workspaceId, req.project)
    requireValue(entry && gen?.valid(), 'snapshot_changed')
    if (available(entry)) return gen
    entry.failure = undefined
    try {
      const snapshot = await load(req, root)
      requireValue(gen.valid(), 'snapshot_changed')
      retain(entry, snapshot)
      return gen
    } catch (error) {
      if (gen.valid() && !available(entry)) entry.failure = error
      throw error
    }
  }
  async function bodySource(gen) {
    const req = { workspaceId:gen.workspaceId, project:gen.projectId, epoch:gen.epoch }
    const entry = matching(req, gen.root)
    requireValue(entry && gen.valid(), 'snapshot_changed')
    if (!available(entry)) await fill(req, gen.root)
    requireValue(gen.valid() && available(entry), 'snapshot_changed')
    return entry.snapshot.source
  }

  function publish(req, root, data, proof, snapshot) {
    const start = performance.now()
    const key = req.workspaceId
    const prior = libraries.get(key)
    const same = matching(req, root)
    const previous = find(prior, req.project)?.gen ?? prior?.current
    requireValue(key && req.epoch && data.workspaceId === key && data.epoch === req.epoch &&
      data.projectId === req.project && data.header?.governanceReview?.targetProjectId === req.project &&
      Array.isArray(data.pool) && (!prior?.proof || proof), 'invalid_projection')
    const targets = targetsOf(data)
    const { headEventHash:head, version } = data.header
    requireValue(!same || (same.head === head && same.version === version), 'snapshot_changed')
    const entry = same ?? { root, epoch:req.epoch, head, version, groups:new Map(), proof }
    const expires = data.expires ?? Infinity
    const accepted = Date.now()
    requireValue(expires >= accepted && (!proof || proof()), 'snapshot_changed')
    const valid = (now = Date.now()) => libraries.get(key)?.groups.has(gen) && accepted <= now && now <= expires
    // The vector store is partitioned by library and exact row content. The
    // in-memory model/index identity is the group's own immutable pool.
    const gen = prepare({ ...data, root, expires, header:targets.get(req.project), indexScope:key }, valid,
      previous?.root === root ? previous : undefined, { resident:true })
    gen.index = createIndex?.(gen, key)
    const stale = []
    for (const group of entry.groups.values()) {
      if (!group.gen.valid()) stale.push(group.gen)
      else if ([...group.targets.keys()].some(id => targets.has(id))) {
        // A time boundary can merge previously different visibility groups.
        // Only a fresh local derivation can supersede a live target this way.
        requireValue(snapshot, 'invalid_projection')
        stale.push(group.gen)
      }
    }
    requireValue(Date.now() <= expires && (!proof || proof()), 'snapshot_changed')
    gen.readBatch = createBodyReader(gen, { ...bodyOptions, device, proof,
      getSource:proof ? () => bodySource(gen) : undefined })
    if (snapshot) retain(entry, snapshot)
    if (!same && libraries.has(key)) remove(key)
    for (const old of stale) retire(entry, old)
    if (entry.groups.size >= groupCapacity) retire(entry, entry.groups.keys().next().value)
    if (!same && libraries.size >= capacity) remove(libraries.keys().next().value)
    touch(key, entry, { gen, targets, views:new Map([[req.project, gen]]) })
    gen.delta.publishMs = performance.now() - start
    published?.(key, gen)
    return gen
  }
  function derive(req, root, snapshot, reused) {
    const start = performance.now()
    const { data } = projectGeneration(snapshot, req.project, new Date().toISOString())
    const projectMs = performance.now() - start
    const gen = publish(req, root, data, snapshot.proof, snapshot)
    Object.assign(gen.delta, { sourceMs:reused ? 0 : snapshot.loadMs, projectMs, sourceReused:reused })
    return gen
  }
  function known(req, root) {
    const existing = hit(req, root)
    if (existing) return existing
    const entry = matching(req, root)
    if (available(entry)) return derive(req, root, entry.snapshot, true)
  }
  function lookup(req, root) {
    const existing = known(req, root)
    if (existing) return existing
    requireValue(req.projection, 'need_projection')
    return publish(req, root, req.projection)
  }
  async function resolve(req, root) {
    const existing = known(req, root)
    if (existing) return existing
    if (req.projection) {
      const binding = { libraryId:req.workspaceId, libraryPath:root, entry:{ projectPath:root } }
      const proof = await sourceProof(binding, device)
      requireValue(proof.key === req.epoch && proof(), 'snapshot_changed')
      return known(req, root) ?? publish(req, root, req.projection, proof)
    }
    const snapshot = await load(req, root)
    const shared = known(req, root)
    if (shared) {
      retain(matching(req, root), snapshot)
      return shared
    }
    return derive(req, root, snapshot, false)
  }
  function* entries() {
    for (const [key, entry] of libraries) yield [key, entry.current]
  }
  function stats() {
    let groups = 0, sources = 0
    for (const entry of libraries.values()) {
      groups += entry.groups.size
      if (entry.snapshot) sources++
    }
    return { libraries:libraries.size, groups, sources, sourceBytes }
  }
  return { lookup, resolve, get, prepare:fill, ready, stats, entries, [Symbol.iterator]:entries }
}
