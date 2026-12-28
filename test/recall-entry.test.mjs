// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Load the registry and engine only in the isolated child. A real device may
// exist on the test runner and remains outside the fixture.
async function checkBindings(engineUrl, libraryUrl) {
  const { strict: check } = await import('node:assert')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { bindingFor, confirmScope } = await import(engineUrl)
  const { createLibrary } = await import(libraryUrl)
  const home = process.env.HOME
  const device = process.env.EINZBERN_HOME
  const cwd = join(home, 'outside')
  const libraryPath = join(home, 'library')
  const at = '2026-12-28T00:00:00Z'
  const { manifest:{ libraryId } } = await createLibrary(libraryPath, { createdAt:at })
  const registry = join(device, 'registry.json')
  const register = (...entries) => writeFileSync(registry, JSON.stringify({
    schemaVersion:'einzbern.registry.v2', entries,
  }))
  const first = { libraryId, projectPath:'../original', libraryPath:'../library',
    gitRemote:null, projectId:'project:' + 'a'.repeat(24), cloudHosted:false, registeredAt:at }
  const other = { ...first, projectPath:'../other', projectId:'project:' + 'b'.repeat(24) }
  await check.rejects(bindingFor({ cwd }), { reasonCode:'LIBRARY_NOT_REGISTERED' })
  const legacy = { ...first, projectPath:'../outside' }
  delete legacy.projectId
  register(first, legacy)
  const registeredWithoutProject = await bindingFor({ cwd })
  check.equal(registeredWithoutProject.via, 'project-path')
  check.equal(registeredWithoutProject.entry.projectId, null)
  check.equal(registeredWithoutProject.entry.projectPath, cwd)
  register(first, other)
  for (const entry of [first, other]) {
    const registered = await bindingFor({ cwd:join(device, entry.projectPath) })
    check.equal(registered.entry.projectId, entry.projectId)
  }
  const detached = await bindingFor({ cwd })
  check.equal(detached.via, 'single-library')
  check.equal(detached.libraryId, libraryId)
  check.equal(detached.libraryPath, libraryPath)
  check.equal(detached.entry.projectId, null)
  check.equal(detached.entry.projectPath, null)
  await check.rejects(bindingFor({ cwd, project:first.projectId }), /scope_mismatch/u)
  await check.rejects(bindingFor({ cwd, workspace:home }), /scope_mismatch/u)
  register(first, { ...other, libraryPath:'../missing' })
  await check.rejects(bindingFor({ cwd }), { reasonCode:'LIBRARY_AMBIGUOUS' })
  await check.rejects(confirmScope({ cwd }, undefined, detached, () => true, device),
    { reasonCode:'LIBRARY_AMBIGUOUS' })
  register({ ...first, libraryId:'library:' + 'b'.repeat(24) })
  await check.rejects(bindingFor({ cwd }), { reasonCode:'LIBRARY_REGISTRY_MISMATCH' })
  writeFileSync(registry, '{')
  await check.rejects(bindingFor({ cwd }), { reasonCode:'LIBRARY_REGISTRY_INVALID' })
  writeFileSync(join(device, 'user-disabled'), '')
  await check.rejects(bindingFor({ cwd }), { reasonCode:'USER_DISABLED' })
}

test('single-library recall keeps project identity empty and rechecks routing changes', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'entry-bind-'))
  t.after(() => dir.remove())
  const home = realpathSync(dir.path)
  const device = join(home, '.einzbern')
  for (const name of ['original', 'other', 'outside', '.einzbern']) mkdirSync(join(home, name))
  const modules = ['../engine/identity.mjs', '../.baselines/einzbern/dist/build/packages/core/src/ether-library.js']
    .map(name => new URL(name, import.meta.url).href)
  const input = 'await (' + checkBindings.toString() + ')(...' + JSON.stringify(modules) + ')'
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd:home, input, encoding:'utf8', timeout:15000,
    env:{ HOME:home, TMPDIR:home, EINZBERN_HOME:device, PATH:process.env.PATH },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
