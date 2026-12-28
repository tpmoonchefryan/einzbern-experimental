// SPDX-License-Identifier: Apache-2.0
// Offline after bootstrap. All installer runs use a disposable device directory.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pair } from './helper.mjs'
import { pack } from './pack-release.mjs'
import { verifyCompanion } from './verify-companion.mjs'
import { archiveNames, modelInputs, modelDigests } from './signing/statement.mjs'
import { CHANNEL_VERSION as version, verifyOfficial } from '../skill/mana-orchestrate/scripts/install.mjs'

process.umask(0o077)
const root = resolve(import.meta.dirname, '..')
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const node = (args, options = {}) => execFileSync(process.execPath, args,
  { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 4194304, ...options })
const [engine, archive] = archiveNames(version)
const source = 'skill/mana-orchestrate'
const stage = mkdtempDisposableSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'emx-verify-'))
const work = stage.path
const arg = process.argv.slice(2)
assert(!arg.length || (arg.length === 2 && arg[0] === '--out'), 'usage: preflight.mjs [--out DIR]')
const out = arg.length ? resolve(arg[1]) : join(work, 'packages')
const isolated = process.platform === 'linux' ? mkdtempDisposableSync('/tmp/emx-lab-') : null
const home = isolated?.path ?? join(work, 'home')
const device = join(home, '.einzbern')
const env = { HOME: home, EINZBERN_HOME: device, PATH: process.env.PATH, TMPDIR: work }
const fullModels = process.env.EMX_PREFLIGHT_MODELS && resolve(process.env.EMX_PREFLIGHT_MODELS)
if (isolated) env.EMX_LAB_HOME = home
if (fullModels) {
  env.UV_CACHE_DIR = execFileSync('uv', ['cache', 'dir'], { encoding: 'utf8' }).trim()
  env.UV_PYTHON_INSTALL_DIR = execFileSync('uv', ['python', 'dir'], { encoding: 'utf8' }).trim()
}
const helper = join(work, 'helper')
const installer = join(helper, source, 'scripts/install.mjs')
const run = args => JSON.parse(node(args, { env, cwd: work }))
function denied(args, code) {
  const result = spawnSync(process.execPath, [installer, ...args], { env, cwd: work, encoding: 'utf8', timeout: 60000 })
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stderr).reasonCode, code)
}

try {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  assert.equal(git('status', '--porcelain'), '', 'use a clean engine commit')
  node(['scripts/baselines.mjs'])
  assert.equal(hash(join(root,'distribution/pnpm-lock.yaml')), hash(join(root,'.baselines/einzbern/pnpm-lock.yaml')))
  const result = pair('render', helper)
  assert.deepEqual(pair('verify', helper), result)
  const readme = join(helper, 'README.md')
  const before = readFileSync(readme)
  writeFileSync(readme, 'unexpected edit')
  assert.throws(() => pair('verify', helper), /generated file differs/)
  writeFileSync(readme, before)
  const packInfo = pack(out)
  assert.equal(packInfo.file, engine)
  assert.equal(hash(join(out, engine)), packInfo.sha256)
  modelInputs(out)
  const modelProof = modelDigests(out)
  const gzipHeader = readFileSync(join(out, engine)).subarray(0, 10)
  assert.equal(gzipHeader.readUInt32LE(4), 0, 'gzip timestamp must be fixed')
  assert.equal(gzipHeader[9], 255, 'gzip header must be platform neutral')
  const second = pack(join(work, 'second-build'))
  assert.deepEqual(packInfo, second, 'non-reproducible package')
  const emitted = node([join(helper, source, 'scripts/create-skill-archive.mjs'), '--output', join(out, archive)]).trim()
  assert.equal(emitted, result.archiveSha256)
  assert.equal(hash(join(out, archive)), emitted)
  const companion = verifyCompanion(readFileSync(join(out, engine)), readFileSync(join(out, archive)),
    version, modelProof.modelManifestSha256)
  assert.throws(() => verifyOfficial(Buffer.from('{}'), 'engine', packInfo.sha256, version))
  const community = join(work, 'experimental.community.tar.gz')
  copyFileSync(join(out, engine), community)
  if (!isolated) mkdirSync(home)
  denied(['--version', '6.0.0-experimental.999'], 'INSTALL_VERSION_MISMATCH')
  denied(['--archive', community], 'INSTALL_SHA256_MISSING')
  denied(['--archive', community, '--sha256', '0'.repeat(64)], 'INSTALL_ARCHIVE_DIGEST_MISMATCH')
  denied(['--archive', join(out, engine)], 'OFFICIAL_SIGNATURE_INVALID')
  const signed = join(work, 'signed.tar.gz')
  copyFileSync(join(out, engine), signed)
  writeFileSync(signed + '.sig.json', '{}')
  denied(['--archive', signed + '.sig.json', '--sha256', packInfo.sha256], 'OFFICIAL_SIGNATURE_INVALID')
  assert(!existsSync(join(device, 'engine/current')))
  const local = ['--archive', community, '--sha256', packInfo.sha256]
  const cli = join(device, 'engine/einzbern.mjs')
  const broken = join(work, 'bad.tar.zst')
  writeFileSync(broken, 'invalid model')
  denied([...local, '--model-archive', broken], 'MODEL_INSTALL_FAILED')
  assert(!existsSync(join(device, 'engine/current')))
  function checkInstall(source) {
    const installed = run([installer, ...local, ...(fullModels ? ['--model-archive', fullModels] : ['--no-models'])])
    assert.equal(installed.models.source, fullModels ? source : 'skipped')
    if (fullModels) {
      assert.deepEqual(installed.models.probes, ['R', 'W', 'T'])
      assert.equal(installed.models.sha256, modelProof.modelSha256)
    }
    assert.equal(installed.reasonCode, 'INSTALL_ENGINE_READY')
    assert.equal(installed.officialSignatureVerified, false)
    assert.equal(installed.installTreeDigest, packInfo.installTreeDigest)
    assert.equal(run([cli, 'engine-list']).current.version, version)
    assert.deepEqual(run([cli, 'emx-telemetry', 'status']), { enabled: false, resident: null, default: false })
    const demo = run([join(device, 'engine', version, 'emx/emx'), 'demo'])
    assert.deepEqual(demo.result.refs, ['current#D2'])
    assert.deepEqual(demo.mandatory, ['scope#D1'])
    assert(!existsSync(join(home, '.local/share/emx/events.sqlite')))
  }
  checkInstall('local')
  const serviceDir = join(home, '.local/share/emx')
  mkdirSync(serviceDir, { recursive: true })
  if (fullModels) {
    const overlay = join(device, 'engine', version, 'emx')
    const ctl = join(overlay, 'scripts/models.mjs')
    const current = run([ctl, 'status'])
    assert(current.installed)
    assert.equal(run([ctl, 'rollback']).active, 'rules')
    assert(!run([ctl, 'status']).installed)
    assert.deepEqual(run([ctl, 'use', current.active]).probes, ['R', 'W', 'T'])
    const service = spawn(process.execPath, [join(overlay, 'hosts/memory.mjs')], {
      env, cwd: serviceDir, stdio: ['ignore', 'ignore', 'inherit'],
    })
    try {
      let ready = false
      for (let i = 0; i < 100 && service.exitCode === null; i++) {
        await delay(100)
        if (!existsSync(join(serviceDir, 'memory.sock'))) continue
        const { response } = run([cli, 'emx-status'])
        if (response.ready && response.enabled && !response.telemetry) {
          ready = true
          break
        }
      }
      assert(ready, 'packaged resident failed to warm up')
      assert(!existsSync(join(serviceDir, 'events.sqlite')))
    } finally {
      if (service.exitCode === null && service.signalCode === null) {
        const done = once(service, 'exit')
        service.kill()
        await done
      }
    }
  }
  writeFileSync(join(serviceDir, 'active.json'), '{}', { flag: 'wx' })
  denied(local, 'EXPERIMENTAL_SERVICE_ACTIVE')
  denied(['--version','5.11.1','--switch-from',version], 'EXPERIMENTAL_SERVICE_ACTIVE')
  assert.equal(run([cli, 'engine-list']).current.version, version)
  renameSync(join(serviceDir, 'active.json'), join(work, 'service-marker'))
  // Install the pinned, freshly built base on the disposable device. Then
  // switch through Experimental and check the official engine rollback.
  const upstream = JSON.parse(node(['.baselines/einzbern/scripts/pack-release.mjs', '--out', join(work, 'stable')]))
  const prior = join(work, 'pinned.community.tar.gz')
  copyFileSync(upstream.archive, prior)
  const stable = ['--version', '5.11.1', '--archive', prior, '--sha256', upstream.sha256]
  denied(stable, 'INSTALL_CHANNEL_CHANGE_REQUIRED')
  denied([...stable, '--switch-from', '0.0.0'], 'INSTALL_CURRENT_CHANGED')
  assert.equal(run([installer, ...stable, '--switch-from', version]).current.version, '5.11.1')
  denied(local, 'INSTALL_CHANNEL_CHANGE_REQUIRED')
  local.push('--switch-from', '5.11.1')
  checkInstall('cache')
  assert.equal(run([cli, 'engine-list']).current.previous, '5.11.1')
  run([cli, 'engine-rollback', '--at', new Date().toISOString()])
  assert.equal(run([cli, 'engine-list']).current.version, '5.11.1')
  const receipt = { schemaVersion: 'einzbern.experimental.preflight.v1', version, commit: result.source.commit,
    engine: packInfo, skill: { archive, sha256: emitted }, companion, reproducible: true, freshInstall: true,
    models: { ...modelProof, verifiedInstallation: Boolean(fullModels) },
    defaultTelemetry: false, rollback: '5.11.1', signed: false, published: false }
  writeFileSync(join(out, 'preflight.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(receipt))
} finally {
  isolated?.remove()
  stage.remove()
}
