// SPDX-License-Identifier: Apache-2.0
import { realpath } from 'node:fs/promises'
import { userDisabled } from '../.baselines/einzbern/dist/build/packages/core/src/device-home.js'
import { openLibrary } from '../.baselines/einzbern/dist/build/packages/core/src/ether-library.js'
import { pathIsInside } from '../.baselines/einzbern/dist/build/packages/core/src/path-containment.js'
import { readRegistry } from '../.baselines/einzbern/dist/build/packages/core/src/registry.js'

function fail(reasonCode) {
  throw Object.assign(Error(reasonCode), { reasonCode })
}

// Only recall, reference reads and their read-only projections use this route.
// Match canonical paths in the registry. Do not probe an unknown checkout's Git
// configuration, search its parents for library markers, or infer a write target.
export function selectRecallEntry(entries, cwd) {
  const matches = entries.filter(item => pathIsInside(item.projectPath, cwd))
  if (matches.length) {
    const nearest = matches.reduce((a, b) => a.projectPath.length >= b.projectPath.length ? a : b)
    if (matches.some(item => item.projectPath === nearest.projectPath &&
        (item.libraryId !== nearest.libraryId || item.libraryPath !== nearest.libraryPath ||
          item.projectId !== nearest.projectId))) fail('LIBRARY_AMBIGUOUS')
    return { ...nearest, projectId: nearest.projectId ?? null }
  }
  // The device's separate coordination store is never an implicit knowledge
  // source. An explicitly registered coordination directory still matched above.
  const libraries = entries.filter(item => item.chainRole !== 'coordination')
  if (!libraries.length) fail('LIBRARY_NOT_REGISTERED')
  const { libraryId, libraryPath } = libraries[0]
  if (libraries.some(item => item.libraryId !== libraryId || item.libraryPath !== libraryPath))
    fail('LIBRARY_AMBIGUOUS')
  return { libraryId, libraryPath, projectId: null, projectPath: null }
}

export async function recallBinding(directory, resolveCurrent) {
  if (userDisabled()) fail('USER_DISABLED')
  const cwd = await realpath(directory)
  if (resolveCurrent) {
    const binding = await resolveCurrent(cwd)
    return { ...binding, cwd, entry: { ...binding.entry, projectId: binding.entry.projectId ?? null } }
  }
  const entry = selectRecallEntry((await readRegistry()).entries, cwd)
  const library = await openLibrary(entry.libraryPath)
  if (library.manifest.libraryId !== entry.libraryId) fail('LIBRARY_REGISTRY_MISMATCH')
  if (userDisabled()) fail('USER_DISABLED')
  return { via: entry.projectPath === null ? 'single-library' : 'project-path', cwd,
    libraryId: entry.libraryId, libraryPath: library.root, entry }
}
