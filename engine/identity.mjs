import { labEntry, labPath, labRoot } from './lab.mjs'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statfsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readUserCrestPath } from '../.baselines/einzbern/dist/build/packages/core/src/machine-settings.js'
import { requireValue } from '../runtime/contract.mjs'
import { darwinContentDigest } from './source-digest.mjs'

const stats = { bigint: true, throwIfNoEntry: false }
function same(a, b) {
  return a === b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.birthtimeNs === b.birthtimeNs &&
    a.size === b.size && a.mode === b.mode && a.blocks === b.blocks)
}

// Only used across process restarts. A metadata fingerprint is not proof
// that a previously validated projection matches today's local source.
function contentDigest(paths, proof) {
  if (process.platform === 'darwin') return darwinContentDigest(paths, proof)
  const hash = createHash('sha256').update(proof.key)
  const buffer = Buffer.allocUnsafe(256 * 1024)
  for (const [path, entry] of paths) {
    if (!entry?.isFile()) continue
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      requireValue(same(entry, fstatSync(fd, stats)), 'snapshot_changed')
      let left = Number(entry.size)
      while (left > 0) {
        const n = readSync(fd, buffer, 0, Math.min(left, buffer.length))
        requireValue(n > 0, 'snapshot_changed')
        hash.update(buffer.subarray(0, n))
        left -= n
      }
      requireValue(same(entry, fstatSync(fd, stats)), 'snapshot_changed')
    } finally { closeSync(fd) }
  }
  requireValue(proof(), 'snapshot_changed')
  return hash.digest()
}

// Cover every source and its directory (including additions, removals and renames).
// Restrict to the measured local filesystem. Watch events and wall time never
// grant permission to reuse a projection. The device cache is not authority.
export function inventory(root, userRoot, device, lab) {
  const paths = new Map()
  const visit = (path, recursive = false) => {
    if (paths.has(path)) return
    const stat = lstatSync(path, stats)
    paths.set(path, stat)
    if (!stat) return
    if (lab) labEntry(lab, path, stat)
    requireValue(!stat.isSymbolicLink() && (stat.isDirectory() || (stat.isFile() && stat.nlink === 1n)),
      'unsafe_source')
    if (recursive && stat.isDirectory()) {
      for (const name of readdirSync(path)) {
        if (path === root && name === '.einzbern') continue
        visit(join(path, name), true)
      }
    }
  }
  visit(root, true)
  visit(userRoot, true)
  for (const name of ['registry.json', 'device.json', 'machine-settings.json', 'engine/current', 'user-disabled',
    'engine-model-policy.json', 'storage-location.json']) visit(join(device, name))
  const proof = () => {
    for (const [path, original] of paths) {
      const current = lstatSync(path, stats)
      if (!same(original, current)) return false
      if (lab && current) labEntry(lab, path, current)
    }
    return true
  }
  const hash = createHash('sha256')
  let bytes = 0
  for (const [path, entry] of paths) {
    if (entry?.isFile()) bytes += Number(entry.size)
    const stamp = entry ? [entry.dev, entry.ino, entry.nlink, entry.ctimeNs, entry.mtimeNs,
      entry.birthtimeNs, entry.size, entry.mode, entry.blocks].join('/') : 'absent'
    hash.update(path + '\0' + stamp + '\0')
  }
  proof.key = hash.digest('hex')
  proof.bytes = bytes
  proof.contentDigest = () => contentDigest(paths, proof)
  return proof
}

export async function bindingFor(req, resolveCurrent) {
  const { recallBinding } = await import('./recall-binding.mjs')
  const binding = await recallBinding(req.cwd, resolveCurrent)
  requireValue((binding.via === 'project-path' || binding.via === 'single-library') &&
    (!req.workspace || resolve(req.workspace) === binding.libraryPath) &&
    (req.project === undefined || req.project === binding.entry.projectId), 'scope_mismatch')
  return binding
}

export async function sourceProof(binding, device) {
  const root = binding.libraryPath
  const user = await readUserCrestPath(device)
  let lab
  if (process.platform === 'linux') {
    lab = labRoot(device)
    labPath(lab, device)
    labPath(lab, root)
    labPath(lab, binding.entry.projectPath ?? binding.cwd)
    if (lstatSync(user, stats)) labPath(lab, user)
    else requireValue(user.startsWith(lab.root + '/'), 'outside_linux_lab')
  } else {
    requireValue(process.platform === 'darwin', 'unsupported_volume')
    for (const path of [root, ...(lstatSync(user, stats) ? [user] : [])])
      requireValue(realpathSync(path) === path && statfsSync(path).type === 0x1a, 'unsupported_volume')
  }
  const proof = inventory(root, user, device, lab)
  proof.user = user
  return proof
}

// Re-resolve after the response as well. A project binding or custom user
// store might have moved between the initial resolution and the inventory.
export async function confirmScope(request, resolveCurrent, binding, proof, device) {
  const [current, user] = await Promise.all([bindingFor(request, resolveCurrent), readUserCrestPath(device)])
  requireValue(current.via === binding.via && current.cwd === binding.cwd &&
    current.libraryId === binding.libraryId && current.libraryPath === binding.libraryPath &&
    current.entry.projectId === binding.entry.projectId && current.entry.projectPath === binding.entry.projectPath &&
    proof.user === user, 'scope_mismatch')
  requireValue(proof(), 'snapshot_changed')
}
