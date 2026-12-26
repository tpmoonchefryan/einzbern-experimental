// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { admission } from '../hosts/admission.mjs'
import { continuation, projectionGate } from '../hosts/projections.mjs'
import { draftBudget } from '../hosts/recovery.mjs'

function connection() {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.destroy = () => {
    socket.destroyed = true
    socket.emit('close')
  }
  return socket
}

const pending = async p => assert.equal(await Promise.race([p, Promise.resolve('waiting')]), 'waiting')

test('one connected builder covers all 63 peers through a long library verification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = projectionGate()
  const socket = connection()
  assert.equal(gate.wait('L/P', 'one', randomUUID(), socket), undefined)
  const peers = Array.from({ length: 63 }, () => gate.wait('L/P', 'one', randomUUID(), connection()))
  assert(peers.every(p => p && p === peers[0]))
  for (let n = 0; n < 7; n++) {
    t.mock.timers.tick(8000)
    await pending(peers[0])
  }
  assert.equal(socket.listenerCount('close'), 1)
  gate.published('L/P', 'one')
  assert((await Promise.all(peers)).every(x => x === 'published'))
  assert.equal(socket.listenerCount('close'), 0)
  t.mock.timers.tick(9000)
  assert.equal(socket.destroyed, false)
})

test('a crashed builder wakes peers immediately, without affecting another scope or retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = projectionGate()
  const dead = connection(), other = connection(), live = connection()
  const first = randomUUID()
  gate.wait('L/P', 'one', first, dead)
  const retry = gate.wait('L/P', 'one', randomUUID())
  gate.wait('L/Q', 'one', randomUUID(), other)
  const different = gate.wait('L/Q', 'one', randomUUID())
  dead.destroy()
  assert.equal(await retry, 'projection_lost')
  assert.equal(gate.wait('L/P', 'one', randomUUID(), live), undefined)
  const later = gate.wait('L/P', 'one', randomUUID())
  gate.abandoned('L/P', 'one', first, true)
  dead.emit('close')
  t.mock.timers.tick(8001)
  await pending(different)
  await pending(later)
  gate.published('L/P', 'one')
  assert.equal(await later, 'published')
  other.destroy()
  assert.equal(await different, 'projection_lost')
})

test('a hung builder cannot renew the W deadline or retain a ticket after timeout', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  assert.equal(draftBudget, 60000)
  const gate = projectionGate({boundTimeout: 2 * draftBudget})
  const socket = connection()
  const take = admission({ clients: 1 })
  const first = take()
  socket.once('close', first.release)
  gate.wait('L/P', 'one', randomUUID(), socket)
  const peer = gate.wait('L/P', 'one', randomUUID())
  t.mock.timers.tick(draftBudget - 1)
  await pending(peer)
  assert.equal(take(), undefined)
  const late = gate.wait('L/P', 'one', randomUUID())
  t.mock.timers.tick(1)
  assert.equal(await late, 'projection_lost')
  assert.equal(await peer, 'projection_lost')
  assert.equal(socket.destroyed, true)
  assert(take())
})

test('closed, explicitly abandoned and old-style owners never leave a lasting reservation', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const gate = projectionGate({capacity: 1})
  const socket = connection()
  socket.destroy()
  gate.wait('L/P', 'one', randomUUID(), socket)
  const id = randomUUID(), next = connection()
  assert.equal(gate.wait('L/P', 'one', id, next), undefined)
  const peer = gate.wait('L/P', 'one', randomUUID())
  gate.abandoned('L/P', 'one', id, true)
  assert.equal(await peer, 'snapshot_changed')
  assert.equal(next.listenerCount('close'), 0)
  assert.equal(gate.wait('L/P', 'two', randomUUID()), undefined)
  const old = gate.wait('L/P', 'two', randomUUID())
  t.mock.timers.tick(8000)
  assert.equal(await old, 'projection_lost')
})

test('a continuation cannot change the selected workspace, kind, policy or text', () => {
  const id = randomUUID(), version = 'synthetic-version'
  const request = Object.freeze({id, version, inline:true, slot:'W', kind:'card',
    workspaceId:'lib', project:'p', epoch:'epoch', query:'draft', policy:'fusion'})
  const projection = {projectId:'p', workspaceId:'lib', epoch:'epoch'}
  const publication = {id, version, projection}
  const cancelled = {id, version, abandon:true, changed:true}
  assert.deepEqual(continuation(request, publication), { ...request, projection })
  assert.deepEqual(continuation(request, cancelled), { ...request, abandon:id, changed:true })
  for (const extra of [{ id:'wrong' }, { version:'other' }, { slot:'T' }, { kind:'minutes' }, { query:'new' },
    { project:'next' }, { workspaceId:'next' }, { epoch:'other' }, { policy:'different' }, { changed:false }])
    assert.throws(() => continuation(request, { ...publication, ...extra }), /invalid_/)
  for (const frame of [null, {}, {id,version}, {id,version,projection:[]}, {...cancelled,projection},
    { ...publication, projection:null }, { ...cancelled, changed:1 }])
    assert.throws(() => continuation(request, frame), /invalid_/)
  for (const first of [{slot:'R'}, {inline:false}, {projection}, {abandon:id}])
    assert.throws(() => continuation({ ...request, ...first }, publication), /invalid_request/)
})
