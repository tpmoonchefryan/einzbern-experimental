import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { planOpenCodePlugin, applyOpenCodePlugin } from '../.baselines/einzbern/dist/build/packages/core/src/opencode-host.js'
import { computeInstallTreeDigest } from '../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js'
import { installedModels } from '../runtime/model-state.mjs'
import { configureProfiles, restoreProfiles } from './dsh.mjs'

process.umask(0o077)
const repo = fileURLToPath(new URL('../', import.meta.url))
const home = homedir()
const device = join(home, '.einzbern')
const app = join(home, '.local/share/emx')
const domain = 'gui/' + process.getuid()
const pointer = join(device, 'engine/current')
const receipt = join(app, 'active.json')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
// Existing installations can have a different launchd label. Recover it
// only from the exact plist witnessed in the private activation receipt.
const agents = join(home, 'Library/LaunchAgents')
function serviceLabel() {
  if (!existsSync(receipt)) return 'org.einzbern.experimental.memory'
  const { plistHash, launchLabel } = read(receipt)
  if (launchLabel === 'org.einzbern.experimental.memory') return launchLabel
  const matches = readdirSync(agents).filter(name => /^[a-zA-Z0-9.-]+\.emx-memory\.plist$/u.test(name) &&
    digest(join(agents, name)) === plistHash)
  if (matches.length !== 1) throw Error('original LaunchAgent not found or edited')
  return matches[0].slice(0, -6)
}
const label = serviceLabel()
const agent = join(agents, label + '.plist')
const current = () => read(pointer).version
const at = () => new Date().toISOString()
const check = (value, message) => { if (!value) throw Error(message) }
const invoke = (...args) => JSON.parse(execFileSync(process.execPath,
  [join(device, 'engine/einzbern.mjs'), ...args], { encoding: 'utf8', timeout: 150000 }))
const launch = (...args) => execFileSync('/bin/launchctl', args, { encoding: 'utf8', stdio: 'pipe' })
function loaded() {
  try { launch('print', domain + '/' + label); return true } catch { return false }
}
function xml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function plist(version, cwd) {
  const service = join(device, 'engine', version, 'emx/hosts/memory.mjs')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>
<string>${xml(process.execPath)}</string>
<string>--expose-gc</string><string>${xml(service)}</string>
</array>
<key>WorkingDirectory</key><string>${xml(cwd)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardErrorPath</key><string>${xml(join(app, 'service.log'))}</string>
</dict></plist>\n`
}

async function rollback() {
  const data = read(receipt)
  const state = read(pointer)
  check(state.version === data.base || state.version === data.version && state.previous === data.base, 'version changed')
  if (existsSync(agent)) check(digest(agent) === data.plistHash, 'LaunchAgent was edited')
  if (state.version === data.version && !data.attached) invoke('engine-rollback', '--at', at())
  check(current() === data.base, 'rollback failed')
  if (loaded()) launch('bootout', domain + '/' + label)
  for (let i = 0; i < 50 && loaded(); i++) await delay(100)
  check(!loaded(), 'agent is still unloading')
  if (existsSync(agent)) renameSync(agent, join(data.backup, 'agent.plist'))
  if (data.pluginCreated) {
    const plan = await planOpenCodePlugin({ home, deviceHome: device, install: false })
    if (plan?.action === 'remove' && digest(plan.path) === data.pluginHash) {
      await applyOpenCodePlugin(plan, { deviceHome: device, at: at() })
    }
  }
  restoreProfiles(data.backup)
  renameSync(receipt, join(data.backup, 'activation.json'))
  console.log(JSON.stringify({ current: current(), loaded: loaded(), recovered: true }))
}

async function install(version, attached = false) {
  check(process.platform === 'darwin', 'launchd requires macOS')
  check(/^6\.0\.0-experimental\.[1-9]\d*$/.test(version), 'invalid version')
  check(current() === (attached ? version : '5.11.1') && !existsSync(receipt) && !existsSync(agent) && !loaded(), 'pre-existing installation')
  check(installedModels(device), 'models not installed')
  const release = attached ? read(join(repo, 'release.json')) : read(join(repo, '.local', version + '.json'))
  if (attached) {
    const installed = join(device, 'engine', version)
    check(release.channel === 'einzbern-experimental' && fileURLToPath(import.meta.url) ===
      join(installed, 'emx/scripts/service.mjs'), 'use installed service script')
    release.sha256 = (await computeInstallTreeDigest(installed)).sha256
  } else release.dest = join(repo, '.local/releases', version)
  check(release.version === version, 'release version mismatch')
  const backup = join(app, 'recovery', 'activation-' + Date.now())
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  const files = ['engine/current', 'engine/einzbern.mjs', 'engine/hook.mjs', 'registry.json']
  for (const file of files) writeFileSync(join(backup, file.replaceAll('/', '-')), readFileSync(join(device, file)))
  const config = plist(version, app)
  const plan = await planOpenCodePlugin({ home, deviceHome: device })
  check(!plan?.conflict, 'managed plugin has local edits')
  const data = { attached, launchLabel: label, base: current(), version, backup, installedAt: at(), digest: release.sha256,
    plistHash: createHash('sha256').update(config).digest('hex'),
    pluginCreated: plan?.action === 'create', pluginHash: plan?.after && createHash('sha256').update(plan.after).digest('hex') }
  writeFileSync(receipt, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    if (!attached) invoke('engine-update', '--from', release.dest, '--sha256', release.sha256, '--version', version, '--at', at())
    check(current() === version && invoke('engine-list').engineVersion === version, 'switch failed')
    if (data.pluginCreated) await applyOpenCodePlugin(plan, { deviceHome: device, at: at() })
    mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true })
    writeFileSync(agent, config, { flag: 'wx', mode: 0o600 })
    execFileSync('/usr/bin/plutil', ['-lint', agent])
    launch('bootstrap', domain, agent)
    for (let i = 0; i < 30; i++) {
      await delay(500)
      try {
        const result = invoke('emx-status')
        if (result.version === version && result.response?.enabled && result.response.ready) {
          const dsh = configureProfiles(home, backup)
          // Only the foreground attach command can read its registered project.
          // Launchd never walks the registry or opens the user's library by itself.
          let warmup = { state: 'unbound' }
          try {
            const binding = invoke('library-resolve', '--cwd', process.cwd())
            if (binding.via === 'project-path') {
              const priming = invoke('emx-warm')
              warmup = { state: priming.indexReady ? 'ready' : 'building', indexes: priming.indexes }
            }
          } catch { warmup = { state: 'unavailable' } }
          console.log(JSON.stringify({ ...data, dsh, warmup, service: result.response }))
          return
        }
      } catch { /* launchd has not yet opened the socket */ }
    }
    throw Error('service not reachable')
  } catch (error) {
    await rollback()
    throw error
  }
}

check(!process.env.EINZBERN_HOME || process.env.EINZBERN_HOME === device, 'device mismatch')
if (process.argv[2] === 'install') await install(process.argv[3])
else if (process.argv[2] === 'attach') await install(current(), true)
else if (process.argv[2] === 'rollback') await rollback()
else if (process.argv[2] === 'configure-dsh') {
  const active = read(receipt)
  check(current() === active.version && invoke('emx-status').response?.ready, 'service unavailable')
  console.log(JSON.stringify({ dsh: configureProfiles(home, active.backup) }))
} else throw Error('install VERSION | attach | rollback | configure-dsh')
