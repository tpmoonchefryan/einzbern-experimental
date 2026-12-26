import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readUserCrestPath } from '../.baselines/einzbern/dist/build/packages/core/src/machine-settings.js'
import { requireValue } from '../runtime/contract.mjs'

const stats = { bigint: true, throwIfNoEntry: false }
function same(a, b) {
  return a === b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.birthtimeNs === b.birthtimeNs &&
    a.size === b.size && a.mode === b.mode && a.blocks === b.blocks)
}

// Cover every source and its directory (including additions, removals and renames).
// Restrict to the measured local filesystem. Watch events and wall time never
// grant permission to reuse a projection. The device cache is not authority.
export function inventory(root, userRoot, device) {
  const paths = new Map()
  const visit = (path, recursive = false) => {
    if (paths.has(path)) return
    const stat = lstatSync(path, stats)
    paths.set(path, stat)
    if (!stat) return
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
  for (const name of ['registry.json', 'machine-settings.json', 'engine/current', 'user-disabled',
    'engine-model-policy.json', 'storage-location.json']) visit(join(device, name))
  const proof = () => {
    for (const [path, original] of paths) {
      if (!same(original, lstatSync(path, stats))) return false
    }
    return true
  }
  const hash = createHash('sha256')
  for (const [path, entry] of paths) {
    const stamp = entry ? [entry.dev, entry.ino, entry.nlink, entry.ctimeNs, entry.mtimeNs,
      entry.birthtimeNs, entry.size, entry.mode, entry.blocks].join('/') : 'absent'
    hash.update(path + '\0' + stamp + '\0')
  }
  proof.key = hash.digest('hex')
  return proof
}

export async function bindingFor(req, resolveCurrent) {
  const resolveLibrary = resolveCurrent ??
    (await import('../.baselines/einzbern/dist/build/packages/core/src/registry.js')).resolveLibrary
  const binding = await resolveLibrary(req.cwd)
  requireValue(binding.via === 'project-path' && binding.entry.projectId &&
    (!req.workspace || resolve(req.workspace) === binding.libraryPath) &&
    (!req.project || req.project === binding.entry.projectId), 'scope_mismatch')
  return binding
}

export async function sourceProof(binding, device) {
  const root = binding.libraryPath
  const user = await readUserCrestPath(device)
  requireValue(realpathSync(root) === root && process.platform === 'darwin' &&
    statfsSync(root).type === 0x1a, 'unsupported_volume')
  if (lstatSync(user, stats)) {
    requireValue(realpathSync(user) === user && statfsSync(user).type === 0x1a, 'unsupported_volume')
  }
  const proof = inventory(root, user, device)
  proof.user = user
  return proof
}

// Re-resolve after the response as well. A project binding or custom user
// store might have moved between the initial resolution and the inventory.
export async function confirmScope(request, resolveCurrent, binding, proof, device) {
  const [current, user] = await Promise.all([bindingFor(request, resolveCurrent), readUserCrestPath(device)])
  requireValue(current.libraryId === binding.libraryId && current.libraryPath === binding.libraryPath &&
    current.entry.projectId === binding.entry.projectId && current.entry.projectPath === binding.entry.projectPath &&
    proof.user === user && proof(), 'snapshot_changed')
}
