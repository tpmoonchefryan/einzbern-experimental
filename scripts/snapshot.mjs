import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeInstallTreeDigest } from '../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js'
import { backup, rehearse } from '../engine/recovery.mjs'

process.umask(0o077)
const [, , command, directory, project, extra] = process.argv

// Exercise the installation wizard on a clean device without altering the
// live registry. The project is read for compatibility, never reconfigured.
async function preflight(scratch, projectRoot) {
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  const receipt = read(join(scratch, 'rehearsal.json'))
  assert.equal(receipt.verified, true)
  assert.equal(realpathSync(receipt.scratch), scratch)
  const original = read(join(receipt.original, 'verified.json'))
  assert.equal(original.verified, true)
  assert.equal(original.digest, receipt.digest)
  const manifest = join(receipt.original, 'manifest.json')
  const data = readFileSync(manifest)
  assert.equal(createHash('sha256').update(data).digest('hex'), original.digest)
  assert.equal(JSON.parse(data).headEventHash, receipt.head)
  assert.equal(receipt.head, original.head)
  const engine = join(process.env.EINZBERN_HOME || join(homedir(), '.einzbern'), 'engine')
  const { version } = read(join(engine, 'current'))
  assert.match(version, /^(?:5\.11\.(?:1|2-experimental\.\d+)|6\.0\.0-experimental\.[1-9]\d*)$/u)
  const tree = join(engine, version)
  const { sha256 } = await computeInstallTreeDigest(tree)
  const device = mkdtempDisposableSync(join(tmpdir(), 'emx-restore-check-'))
  try {
    const run = (root, ...args) => JSON.parse(execFileSync(process.execPath,
      [join(root, 'scripts/einzbern.mjs'), ...args], { encoding: 'utf8', timeout: 240000,
        maxBuffer: 8 * 1024 * 1024, env: { ...process.env, EINZBERN_HOME: device.path } }))
    const at = new Date().toISOString()
    const installed = run(tree, 'engine-update', '--from', tree, '--sha256', sha256, '--version', version, '--at', at)
    assert.equal(installed.current.version, version)
    const isolated = join(device.path, 'engine', version)
    const library = join(scratch, 'Ether')
    const verified = run(isolated, 'snapshot-verify', '--root', library, '--manifest', manifest)
    assert.equal(verified.reasonCode, 'SNAPSHOT_VERIFIED')
    assert.equal(verified.files, original.files)
    const plan = run(isolated, 'setup', '--mode', 'restore', '--project', projectRoot, '--restore', library,
      '--cloud', 'false', '--at', at)
    assert.equal(plan.reasonCode, 'SETUP_PLAN_READY')
    assert.equal(plan.library.libraryId, original.workspaceId)
    assert.equal(plan.verification.length, 8)
    assert(plan.verification.every(row => row.ok))
    assert.deepEqual(plan.blockers, [])
    assert.deepEqual(plan.questions, [])
    return { at, version, engineDigest: sha256, snapshotDigest: receipt.digest, head: receipt.head,
      files: verified.files, verification: verified.reasonCode, plan: plan.reasonCode, applied: false,
      checks: plan.verification.map(row => row.check), blockers: plan.blockers, questions: plan.questions }
  } finally {
    device.remove()
  }
}

if (command === 'backup' && !directory) {
  console.log(JSON.stringify(await backup(process.cwd())))
} else if (command === 'rehearse' && directory && !project) {
  const original = realpathSync(directory)
  const result = await rehearse(original)
  const receipt = { ...result, original, at: new Date().toISOString() }
  writeFileSync(join(result.scratch, 'rehearsal.json'), JSON.stringify(receipt) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(receipt))
} else if (command === 'preflight' && directory && project && !extra) {
  console.log(JSON.stringify(await preflight(realpathSync(directory), realpathSync(project))))
} else {
  throw Error('usage: node scripts/snapshot.mjs backup | rehearse BACKUP | preflight REPLAY PROJECT')
}
