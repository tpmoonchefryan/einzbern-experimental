import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempDisposableSync, readFileSync, renameSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enrolledDesktopIdentity } from '../engine/peer.mjs'
import { consent, setTelemetry } from '../traces/consent.mjs'
import { Journal } from '../traces/store.mjs'

const identity = { mainId: 'main', coordinatorId: 'coordinator' }
const item = id => ({ id, hostId: 'local', kind: 'codex', cwd: '/project', updatedAt: 12 })
const record = (id, pointer, sourceRef, raw) => ({ conversationId: id, conversationPointer: pointer, sourceRef, raw })
const list = 'mcp__codex_app__list_threads'

test('enrolled desktop identities require both original native ids, host, shape and provenance', () => {
  const main = record('main', '/id', list, item('main'))
  const peer = record('coordinator', '/id', list, item('coordinator'))
  assert(enrolledDesktopIdentity(main, peer, identity))
  for (const change of [{ sourceRef: 'not a supported source' }, { conversationId: 'main' },
    { conversationPointer: '/thread/id' }, { raw: item('other') },
    { raw: { ...peer.raw, hostId: 'remote' } }, { raw: { ...peer.raw, sandbox: { type: 'workspaceWrite' } } }]) {
    assert(!enrolledDesktopIdentity(main, { ...peer, ...change }, identity))
  }
  assert(!enrolledDesktopIdentity(main, peer, { ...identity, mainId: 'foreign' }))
  assert(!enrolledDesktopIdentity(main, peer))
  const wrapped = (id, i) => record(id, '/thread/id', 'native-thread-list-parsed-s1.json#/threads/' + i,
    { schemaVersion: 1, thread: item(id) })
  assert(enrolledDesktopIdentity(wrapped('main', 1), wrapped('coordinator', 0), identity))
  assert(!enrolledDesktopIdentity(wrapped('main', 0), wrapped('coordinator', 0), identity))
})

test('desktop create receipts match the retained response, never just an extracted id', () => {
  const created = { threadId: 'coordinator', hostId: 'local' }
  const parent = { id: 'main', hostId: 'local' }
  assert(enrolledDesktopIdentity(record('main', '/id', 'main-identity-list-raw.json', parent),
    record('coordinator', '/threadId', 'coordinator-create-return.json', created), identity))
  const main = record('main', '/extracted/id', 'main-identity-refresh-1.json#/extracted/id',
    { extracted: item('main'), rawResponseText: JSON.stringify({ threads: [item('main')] }), sourceTool: list })
  const peer = record('coordinator', '/extracted/threadId', 'coordinator-create-response.json#content[0].text',
    { extracted: created, rawResponseText: JSON.stringify(created), sourceTool: 'mcp__codex_app__create_thread' })
  assert(enrolledDesktopIdentity(main, peer, identity))
  for (const raw of ['{}', 'invalid', JSON.stringify({ ...created, threadId: 'other' })]) {
    assert(!enrolledDesktopIdentity(main, { ...peer, raw: { ...peer.raw, rawResponseText: raw } }, identity))
  }
})

test('telemetry requires valid owner-private consent and drops old in-flight work on revocation', t => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'emx-consent-'))
  t.after(() => root.remove())
  const dir = root.path
  const path = join(dir, 'telemetry.json')
  assert.equal(consent(dir), null)
  setTelemetry(dir, true)
  const first = consent(dir)
  assert(first)
  const journal = new Journal(dir, 4, () => consent(dir) === first)
  journal.enqueue({ trace: { trace_id: 'pending' } })
  setTelemetry(dir, false)
  assert.equal(consent(dir), null)
  setTelemetry(dir, true)
  assert.notEqual(consent(dir), first)
  journal.close()
  assert.equal(journal.dropped, 0)
  assert(!existsSync(join(dir, 'events.sqlite')))
  const good = readFileSync(path)
  for (const bad of ['{}', 'bad', '{"version":1,"enabled":"yes"}']) {
    writeFileSync(path, bad)
    assert.equal(consent(dir), null)
  }
  writeFileSync(path, good)
  chmodSync(path, 0o644)
  assert.equal(consent(dir), null)
  chmodSync(path, 0o600)
  renameSync(path, path + '.real')
  symlinkSync(path + '.real', path)
  assert.equal(consent(dir), null)
})
