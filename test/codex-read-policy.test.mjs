// SPDX-License-Identifier: Apache-2.0
// All calls are synthetic hook events. No host tool or peer is contacted.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { bundleEntry } from '../.baselines/einzbern/scripts/lib/bundle.mjs'
import { applyMachineSettingSet, MACHINE_SETTINGS_FILE_NAME } from '../.baselines/einzbern/dist/build/packages/core/src/machine-settings.js'
import { codexReadPolicy } from '../scripts/codex-read-policy.mjs'

const hash = data => createHash('sha256').update(data).digest('hex')
const app = 'mcp__codex_app__'
const tools = ['list_threads', 'read_thread', 'wait_threads'].flatMap(tool =>
  ['', app, 'codex_app__', 'codex_app.'].map(prefix => prefix + tool)).concat([
  'list_agents', 'collaboration.list_agents', 'collaboration__list_agents',
  'multi_agent_v1.list_agents', 'multi_agent_v1__list_agents'])
function directory(device, sessionId, agentId) {
  return join(device, 'codex-query-guards', hash(JSON.stringify({ sessionId, agentId })))
}
function payload(tool_name, session_id, agent_id, status) {
  const thread = { id: 'target', hostId: 'local' }
  const turn = { id: 'last', status }
  return { session_id, agent_id, tool_name, turn_id: 'same-turn', tool_use_id: 'same-call',
    tool_input: { threadId: thread.id, targets: [{ threadId: thread.id }], timeoutMs: 0 },
    tool_response: status === 'unknown' ? { isError: true } : {
      thread, turns: [turn], page: { order: 'newest_first' }, polls: [{ thread, latestTurn: turn }] } }
}

test('read-only hook leaves old cursors untouched across modes and results, retaining native observations', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-read-'))
  const original = process.env
  process.env = { HOME: temp.path, EINZBERN_HOST: 'codex', PATH: original.PATH, EINZBERN_HOME: temp.path }
  t.after(() => { process.env = original; temp.remove() })
  const { code } = await bundleEntry(resolve(import.meta.dirname, '../.baselines/einzbern/scripts/einzbern-hook.mjs'))
  assert.equal(hash(code), '97ddd16d147296aec8b7740e23097bec998a8b34f6f7d21e52da35f217e02c6f')
  const file = join(temp.path, 'new.mjs')
  const old = join(temp.path, 'old.mjs')
  writeFileSync(old, code)
  writeFileSync(file, codexReadPolicy(code, 'einzbern-hook.mjs'))
  const before = (await import(old)).runPeerDispatchHookEvent
  const after = (await import(process.env.EMX_TEST_HOOK ? resolve(process.env.EMX_TEST_HOOK) : file)).runPeerDispatchHookEvent
  const pre = 'pre-tool-use'
  const post = 'post-tool-use'
  const oldDevice = join(temp.path, 'legacy')
  for (const tool of [app + 'list_threads', app + 'read_thread', app + 'wait_threads', 'collaboration.list_agents']) {
    const input = { device: oldDevice, event: pre, payload: payload(tool, tool, null, 'completed') }
    assert.equal(await before(input), null)
    await before({ ...input, event: post })
    assert.equal(JSON.parse(await before(input)).hookSpecificOutput.permissionDecision, 'deny')
    assert.equal(await after(input), null)
  }
  for (const dual of [true, false]) for (const legacy of [undefined, true, false]) {
    const device = join(temp.path, String(dual) + '-' + legacy)
    mkdirSync(device)
    const path = join(device, MACHINE_SETTINGS_FILE_NAME)
    for (const [key, value] of [['codexDualConversation', dual], ['codexAllowNonCoordinatorPolling', legacy]]) {
      if (value !== undefined) await applyMachineSettingSet({ path, key: 'execution.' + key, value: String(value),
        occurredAt: '2026-12-27T00:00:00Z' })
    }
    const saved = readFileSync(path)
    for (const agent of [null, 'worker']) {
      const dir = directory(device, 'session', agent)
      mkdirSync(dir, { recursive: true })
      const cursor = join(dir, 'state.json')
      for (const state of [null, '{broken', ...[true, false].map(blocked => JSON.stringify({
        schemaVersion: 'einzbern.codex-query-guard.v1', sessionId: 'session', agentId: agent,
        blocked, promptDigest: null, rosterRead: true, threadsListed: true,
        pending: blocked ? null : { key: 'prior', turnId: 'old' } }))]) {
        if (state) writeFileSync(cursor, state)
        for (const tool of tools) for (const status of ['inProgress', 'completed', 'unknown']) {
          const body = payload(tool, 'session', agent, status)
          for (const event of [pre, pre, post, pre]) assert.equal(await after({ device, event, payload: body }), null)
        }
        assert.equal(existsSync(cursor) ? readFileSync(cursor, 'utf8') : null, state)
      }
    }
    assert.deepEqual(readFileSync(path), saved)
    const dir = directory(device, 'session', null)
    const cursor = readFileSync(join(dir, 'state.json'))
    const spawn = { session_id: 'session', tool_name: 'collaboration.spawn_agent', tool_response: { agent_id: 'child' } }
    await after({ device, event: post, payload: spawn })
    await after({ device, event: 'subagent-start', payload: { session_id: 'session', agent_id: 'another' } })
    for (const id of ['child', 'another']) {
      const row = JSON.parse(readFileSync(join(dir, 'children', hash(id) + '.json')))
      assert.equal(row.childId, id)
      assert.equal(row.sessionId, 'session')
    }
    assert.deepEqual(readFileSync(join(dir, 'state.json')), cursor)
  }
})

test('unrecognized or already transformed source fails the pinned adaptation', () => {
  const source = readFileSync(resolve(import.meta.dirname,
    '../.baselines/einzbern/dist/build/packages/core/src/codex-query-guard.js'), 'utf8')
  const once = codexReadPolicy(source, 'codex-query-guard.js')
  assert.throws(() => codexReadPolicy(once, 'codex-query-guard.js'), /unexpected Codex/)
  assert.throws(() => codexReadPolicy('', 'codex-batch-run.js'), /unexpected Codex/)
})
