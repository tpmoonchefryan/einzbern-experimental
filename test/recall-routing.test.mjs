// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { selectRecallEntry } from '../engine/recall-binding.mjs'

const directory = name => resolve('fixture', name)
const entry = (library, project, chainRole = 'project') => ({
  libraryId: library, libraryPath: directory(library), projectId: project,
  projectPath: directory(project), chainRole, gitRemote: 'example.invalid/shared',
})

test('detached recall excludes coordination stores and never borrows an identity by remote', () => {
  const coordination = entry('device', 'coordination', 'coordination')
  const lab = entry('ether', 'lab')
  const outside = directory('lab-clone')
  assert.throws(() => selectRecallEntry([coordination], outside), { reasonCode: 'LIBRARY_NOT_REGISTERED' })
  assert.deepEqual(selectRecallEntry([coordination, lab], outside), {
    libraryId: lab.libraryId, libraryPath: lab.libraryPath, projectId: null, projectPath: null,
  })
  assert.deepEqual(selectRecallEntry([coordination, lab], coordination.projectPath), coordination)
  assert.throws(() => selectRecallEntry([lab, entry('second', 'elsewhere')], outside),
    { reasonCode: 'LIBRARY_AMBIGUOUS' })
})

test('the most specific registered directory wins, but conflicting entries never win by order', () => {
  const root = entry('first', 'lab')
  const nested = entry('second', 'lab/subproject')
  const cwd = directory('lab/subproject/src')
  for (const entries of [[root, nested], [nested, root]]) {
    assert.deepEqual(selectRecallEntry(entries, cwd), nested)
    assert.throws(() => selectRecallEntry([...entries, { ...nested, projectId: 'another' }], cwd),
      { reasonCode: 'LIBRARY_AMBIGUOUS' })
  }
})

// Trigger a changed source before inventory so no live socket or real
// device is needed. An unrelated outage still permits normal fallback.
async function deliveryCheck() {
  const { default: check } = await import('node:assert/strict')
  const { attempt } = await import('./hosts/bridge.mjs')
  const request = { host: 'cli', cwd: process.cwd(), at: new Date().toISOString(), query: 'synthetic' }
  const receipts = []
  const receipt = { source: value => receipts.push(value) }
  const outage = () => { throw Error('service_unavailable') }
  check.equal(await attempt(request, outage, receipt), undefined)
  check.equal(receipts.pop().route, 'native')
  for (const changes of [1, 4]) {
    let attempts = 0
    const raced = () => {
      if (++attempts <= changes) throw Error('snapshot_changed')
      return outage()
    }
    await check.rejects(attempt(request, raced, receipt), { reasonCode: 'RECALL_SNAPSHOT_CHANGED' })
    check.equal(attempts, Math.min(changes + 1, 4))
    check.equal(receipts.length, 1)
    const diagnostic = receipts.pop()
    check.equal(diagnostic.route, 'error')
    check.equal(diagnostic.reason, 'snapshot_changed')
    check.equal(diagnostic.retries.length, attempts - 1)
  }
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const disableInFlight = () => {
    mkdirSync(process.env.EINZBERN_HOME, { recursive: true })
    writeFileSync(join(process.env.EINZBERN_HOME, 'user-disabled'), '', { flag: 'wx' })
    return outage()
  }
  await check.rejects(attempt(request, disableInFlight, receipt), { reasonCode: 'USER_DISABLED' })
  check.equal(receipts.length, 1)
  check.equal(receipts[0].route, 'error')
  check.equal(receipts[0].reason, 'USER_DISABLED')
}

test('recall never switches to the old reader after a snapshot conflict or device disable', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'recall-delivery-'))
  t.after(() => temp.remove())
  const home = realpathSync(temp.path)
  const repo = new URL('../', import.meta.url)
  mkdirSync(join(home, 'hosts'))
  copyFileSync(new URL('package.json', repo), join(home, 'release.json'))
  copyFileSync(new URL('hosts/bridge.mjs', repo), join(home, 'hosts/bridge.mjs'))
  for (const path of ['engine', 'runtime', 'traces', 'hosts/advisory.mjs', 'hosts/recovery.mjs'])
    symlinkSync(realpathSync(new URL(path, repo)), join(home, path))
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: home, encoding: 'utf8', timeout: 15000,
    env: { HOME: home, TMPDIR: home, EINZBERN_HOME: join(home, '.einzbern'), PATH: process.env.PATH },
    input: 'await (' + deliveryCheck.toString() + ')()',
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
