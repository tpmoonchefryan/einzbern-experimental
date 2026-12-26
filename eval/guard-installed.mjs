// Read-only audit of installed roles. All hook payload tests and deliberate
// corruption run in a throwaway copy, never as a tool call from an old thread.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempDisposableSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeInstallTreeDigest } from '../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js'
import { canonicalSha256 } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'
import { enrolledDesktopIdentity } from '../engine/peer.mjs'

process.umask(0o077)
process.env.EINZBERN_HOST = 'codex'
const read = path => JSON.parse(readFileSync(path))
const home = join(homedir(), '.einzbern')
const roles = join(home, 'codex-peer-roles')
const active = read(join(home, 'engine/current'))
const distribution = process.argv[2] ? resolve(process.argv[2]) : join(home, 'engine', active.version)
const load = file => import(pathToFileURL(join(distribution, file)))
const core = 'emx/.baselines/einzbern/dist/build/packages/core/src/'
const { inspectCodexPeerRoles, resolveCodexPeerHistoricalReceipt } = await load(core + 'codex-peer-hooks.js')
const { normalizeCodexPeerBatch } = await load(core + 'codex-peer-batch.js')
const { runPeerDispatchHookEvent } = await load('scripts/einzbern-hook.mjs')
const before = await computeInstallTreeDigest(roles)
const audit = await inspectCodexPeerRoles(home)
assert(audit.ready && audit.roles.length > 0)
const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-role-check-'))
const device = temp.path
const copy = join(device, 'codex-peer-roles')
const counts = { roles: 0, history: 0, evidence: 0, denied: 0, native: 0, settingsDenied: 0,
  damagedDenied: 0, newEnrollmentRejected: 0, pending: 0, launcherChecks: 0 }
try {
  cpSync(roles, copy, { recursive: true, force: false, errorOnExist: true })
  assert.equal((await computeInstallTreeDigest(copy)).sha256, before.sha256)
  if (!process.argv[2]) {
    cpSync(join(home, 'engine/current'), join(device, 'engine/current'))
    symlinkSync(distribution, join(device, 'engine', active.version))
  }
  for (const entry of audit.roles) {
    const dir = join(copy, entry.key)
    const path = join(dir, 'role.json')
    const role = read(path)
    const anchor = read(join(dir, 'anchor.json'))
    const seen = new Set()
    let current = role
    for (;;) {
      const { digest, ...payload } = current
      assert.equal(canonicalSha256(payload), digest)
      assert(!seen.has(digest))
      seen.add(digest)
      for (const k of ['mainId', 'coordinatorId', 'libraryId']) assert.equal(current[k], anchor[k])
      if (current.previousDigest === null) break
      assert.match(current.previousDigest, /^[a-f0-9]{64}$/u)
      const previous = read(join(dir, 'history', current.previousDigest + '.json'))
      assert.equal(previous.digest, current.previousDigest)
      counts.history++
      current = previous
    }
    assert.equal(readdirSync(join(dir, 'history')).length, seen.size - 1)
    const receipt = role.receipt
    counts.roles++
    if (!receipt.allTerminal) counts.pending++
    if (entry.status !== 'active' || receipt.schemaVersion !== 'tcrn.codex-peer-batch.v2') continue
    if (!enrolledDesktopIdentity(receipt.manifest.main, receipt.manifest.coordinator, anchor)) continue
    const recovered = await resolveCodexPeerHistoricalReceipt(device, receipt)
    assert.equal(recovered.status, 'matched')
    const artifact = join(device, entry.key + '.json')
    writeFileSync(artifact, JSON.stringify(receipt), { flag: 'wx' })
    const command = join(distribution, 'scripts/einzbern.mjs')
    const replay = JSON.parse(execFileSync(process.execPath,
      [command, 'execution-codex-peer-evidence', '--from-file', artifact],
      { env: { ...process.env, EINZBERN_HOME: device }, maxBuffer: 4 * 1024 * 1024 }))
    assert.equal(replay.digest, receipt.digest)
    counts.evidence++
    assert.throws(() => normalizeCodexPeerBatch(receipt), /startup evidence|sandbox field/)
    counts.newEnrollmentRejected++
    const hook = async (tool, input = {}) => {
      const payload = { session_id: role.coordinatorId, cwd: process.cwd(), hook_event_name: 'PreToolUse',
        tool_name: tool, tool_input: input }
      const output = await runPeerDispatchHookEvent({ device, event: 'pre-tool-use', payload })
      if (!process.argv[2]) {
        const reply = spawnSync(process.execPath, [join(home, 'engine/hook.mjs'), 'pre-tool-use'], {
          encoding: 'utf8', timeout: 15000, input: JSON.stringify(payload),
          env: { HOME: device, EINZBERN_HOME: device, EINZBERN_HOST: 'codex', PATH: process.env.PATH },
        })
        assert.equal(reply.status, 0)
        assert.equal(reply.stderr, '')
        assert.deepEqual(JSON.parse(reply.stdout || 'null'), JSON.parse(output || 'null'))
        counts.launcherChecks++
      }
      return output
    }
    for (const tool of ['mcp__codex_app__create_thread', 'mcp__codex_app__fork_thread']) {
      const r = JSON.parse(await hook(tool)).hookSpecificOutput
      assert.equal(r.permissionDecision, 'deny')
      assert.match(r.permissionDecisionReason, /collaboration.spawn_agent/u)
      counts.denied++
    }
    const settings = await hook('mcp__codex_app__send_message_to_thread',
      { threadId: role.mainId, hostId: 'local', message: 'test', model: 'test' })
    assert.equal(JSON.parse(settings).hookSpecificOutput.permissionDecision, 'deny')
    counts.settingsDenied++
    assert.equal(await hook('collaboration.spawn_agent'), null)
    counts.native++
    const damaged = structuredClone(role)
    damaged.receipt.manifest.coordinator.sourceRef = 'invalid'
    writeFileSync(path, JSON.stringify(damaged))
    const blocked = JSON.parse(await hook('collaboration.spawn_agent')).hookSpecificOutput
    assert.equal(blocked.permissionDecision, 'deny')
    assert.match(blocked.permissionDecisionReason, /recover/i)
    counts.damagedDenied++
    writeFileSync(path, JSON.stringify(role))
  }
  assert(counts.evidence > 0, 'no matching historical desktop roles')
  assert.equal((await computeInstallTreeDigest(roles)).sha256, before.sha256)
  console.log(JSON.stringify({ ...counts, unchanged: true, digest: before.sha256 }))
} finally {
  temp.remove()
}
