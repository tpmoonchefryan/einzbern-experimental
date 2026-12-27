// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, mkdirSync, realpathSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { referenceReader } from '../scripts/reference-reader.mjs'

test('the bundle overlay requires one pinned recall authority and exact anchors', () => {
  const slot = id => `const recall_authority_js_1 = __einzbernBundleRequire(` + id + ');'
  assert.throws(() => referenceReader(''), /ambiguous recall authority/)
  assert.throws(() => referenceReader(slot(1) + slot(2)), /ambiguous recall authority/)
  assert.throws(() => referenceReader(slot(1)), /reference reader shape changed/)
})

// Resolving project and personal paths must always happen under the test
// account, even when the outer runner has a configured device.
async function exercise(scopeModule, libraryModule) {
  const { referenceScope } = await import(scopeModule)
  const { createLibrary } = await import(libraryModule)
  const { writeFileSync, rmSync, renameSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { strict: check } = await import('node:assert')
  const home = process.env.HOME, device = process.env.EINZBERN_HOME
  const lib = join(home, 'Ether'), registry = join(device, 'registry.json')
  const at = '2026-01-01T00:00:00.000Z'
  const { manifest: { libraryId } } = await createLibrary(lib, { createdAt: at })
  const state = { metadata: { workspaceId: libraryId }, headEventHash: '0'.repeat(64) }
  const enroll = id => writeFileSync(registry, JSON.stringify({
    schemaVersion: 'einzbern.registry.v2',
    entries: [{ libraryId, projectPath: '../project', libraryPath: '../Ether',
      gitRemote: null, projectId: 'project:' + id.repeat(24), cloudHosted: false, registeredAt: at }],
  }))
  check.equal(await referenceScope(lib), undefined)
  enroll('a')
  check.equal(await referenceScope(home), undefined)
  process.env.EMX_NATIVE_RECALL = '1'
  check.equal(await referenceScope(lib), undefined)
  delete process.env.EMX_NATIVE_RECALL
  const before = await referenceScope(lib)
  check.equal(typeof before, 'function')
  await before(state)
  await check.rejects(before({ ...state, metadata: { workspaceId: 'wrong' } }), /unverified_library/)
  await check.rejects(before({ ...state, headEventHash: null }), /unverified_library/)
  await check.rejects(before({ ...state, library: { rejectedEvents: [{}] } }), /unverified_library/)

  const marker = join(device, 'user-disabled')
  writeFileSync(marker, '')
  await check.rejects(before(state), { message:'snapshot_changed', reasonCode:'WORKSPACE_INPUT_INVALID' })
  check.equal(await referenceScope(lib), undefined)
  rmSync(marker)
  const scope = await referenceScope(lib)
  enroll('b')
  await check.rejects(scope(state), /scope_mismatch/)
  const bound = await referenceScope(lib)
  writeFileSync(join(lib, 'new-file'), '')
  await check.rejects(bound(state), /snapshot_changed/)
  const prior = await referenceScope(lib)
  renameSync(join(lib, 'new-file'), join(lib, 'moved'))
  await check.rejects(prior(state), /snapshot_changed/)
  process.env.EINZBERN_HOME = home
  check.equal(await referenceScope(lib), undefined)
}

test('reference reads recheck a registered root, source, binding and disable marker', t => {
  if (!['linux', 'darwin'].includes(process.platform)) return t.skip('unsupported platform')
  const tmp = mkdtempDisposableSync('/tmp/emx-lab-')
  t.after(() => tmp.remove())
  const home = realpathSync(tmp.path)
  if (process.platform === 'darwin' && statfsSync(home).type !== 0x1a) return t.skip('requires APFS')
  const device = join(home, '.einzbern'), cwd = join(home, 'project')
  mkdirSync(device, { mode: 0o700 })
  mkdirSync(cwd, { mode: 0o700 })
  const args = ['../engine/reference-scope.mjs', '../.baselines/einzbern/dist/build/packages/core/src/ether-library.js']
    .map(path => JSON.stringify(new URL(path, import.meta.url))).join(',')
  const code = 'await (' + exercise.toString() + ')(' + args + ')'
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    env: { HOME:home, PATH:process.env.PATH, TMPDIR:home, EMX_LAB_HOME:home, EINZBERN_HOME:device },
    encoding:'utf8', cwd, timeout:30000,
  })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout + child.stderr, '')
})
