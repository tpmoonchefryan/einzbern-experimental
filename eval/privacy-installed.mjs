// Run the installed build under a disposable home. Only a verified snapshot
// copy and synthetic events are used. The user's own opt-in is never toggled.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { materializeCopy } from '../engine/recovery.mjs'
import { bindingFor } from '../engine/identity.mjs'
import { installedModels } from '../runtime/model-state.mjs'
import { runId } from '../runtime/antigravity.mjs'

process.umask(0o077)
const backup = realpathSync(process.argv[2])
const data = path => JSON.parse(readFileSync(path))
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const receipt = data(join(backup, 'verified.json'))
const manifest = join(backup, 'manifest.json')
assert(receipt.verified && sha(manifest) === receipt.digest)
const binding = await bindingFor({ cwd: process.cwd() })
assert.equal(receipt.workspaceId, binding.libraryId)
const source = join(homedir(), '.local/share/emx')
const active = data(join(source, 'active.json'))
const tree = join(homedir(), '.einzbern/engine', active.version)
// Darwin's per-user TMPDIR can exceed the Unix socket path limit.
const temp = mkdtempDisposableSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'emx-privacy-check-'))
const root = realpathSync(temp.path)
const target = join(root, '.local/share/emx')
const work = join(root, 'project')
const library = join(root, 'Ether')
const engine = join(root, '.einzbern/engine', active.version)
const env = { HOME: root, PATH: process.env.PATH, EINZBERN_HOME: join(root, '.einzbern') }
const event = { session: 'privacy-test', event_features: { host: 'codex', turn_idx: 1, turns_since_last_recall: 1,
  prev_tool_error: false, error_streak: 0, already_shown_count: 1, has_recall_output: true, new_min_ids_in_output: 1 } }
const call = (...args) => {
  const dir = args[0] === 'engine-update' ? tree : engine
  return JSON.parse(execFileSync(process.execPath, [join(dir, 'scripts/einzbern.mjs'), ...args],
    { cwd: work, env, timeout: 120000, input: JSON.stringify(event), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }))
}
const at = () => new Date().toISOString()
const events = join(target, 'events.sqlite')
const status = () => call('emx-status').response
let service
try {
  mkdirSync(target, { recursive: true, mode: 0o700 })
  mkdirSync(work)
  const distributed = installedModels(join(homedir(), '.einzbern'))
  if (distributed && existsSync(join(tree, 'emx/runtime/models.json'))) {
    for (const name of ['models', distributed.env.split('/').at(-1)]) {
      symlinkSync(join(source, name), join(target, name))
    }
  } else {
    for (const name of [runId, 'cpu']) symlinkSync(join(source, name), join(target, name))
  }
  materializeCopy(join(backup, 'Ether'), library, data(manifest))
  assert.equal(call('engine-update', '--from', tree, '--version', active.version,
    '--sha256', active.digest, '--at', at()).current.version, active.version)
  call('library-register', '--project', work, '--project-id', binding.entry.projectId,
    '--library', library, '--cloud-hosted', 'false', '--at', at())
  service = spawn(process.execPath, [join(engine, 'emx/hosts/memory.mjs')], { cwd: target, env,
    stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 80; i++) {
    await delay(250)
    assert.equal(service.exitCode, null, 'disposable memory service stopped before becoming ready')
    if (existsSync(join(target, 'memory.sock')) && status().ready) break
  }
  const initial = status()
  assert(initial.ready && initial.telemetry === false)
  assert.deepEqual(call('emx-event').response, { action: 'silent', recorded: false })
  assert(!existsSync(events))
  assert.equal(call('emx-telemetry', 'on').resident, true)
  const activeEvent = call('emx-event').response
  assert.equal(activeEvent.action, 'silent')
  assert.equal(activeEvent.fallback, null)
  for (let i = 0; i < 60 && !existsSync(events); i++) await delay(50)
  assert(existsSync(events))
  assert.equal(call('emx-telemetry', 'off').resident, false)
  const db = new DatabaseSync(events, { readOnly: true })
  try {
    const result = db.prepare("SELECT trace_id, slot FROM events WHERE kind='trigger'").all()
    assert.equal(result.length, 1)
    assert.equal(result[0].trace_id, activeEvent.trace_id)
    assert.equal(result[0].slot, 'T')
  } finally {
    db.close()
  }
  const before = sha(events)
  assert.equal(call('emx-event').response.recorded, false)
  assert.equal(status().pid, initial.pid)
  assert.equal(sha(events), before)
  assert.equal(status().telemetry, false)
  console.log(JSON.stringify({ freshDefaultOff: true, optInRecorded: true, optOutUnchanged: true, sameProcess: true }))
} finally {
  if (service && service.exitCode === null && service.signalCode === null) {
    const done = once(service, 'exit')
    service.kill()
    await done
  }
  temp.remove()
}
