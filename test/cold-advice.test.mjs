// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { admission } from '../hosts/admission.mjs'
import { advise } from '../hosts/advisory.mjs'
import { continuation, projectionGate } from '../hosts/projections.mjs'
import { draftBudget, projectionLease } from '../hosts/recovery.mjs'
import { createIndex } from '../policies/availability.mjs'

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
const binding = { libraryId: 'lib', libraryPath: '/lib', entry: { projectId: 'p', projectPath: '/work' } }

test('one connected builder covers all 63 peers until the last millisecond of its lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = projectionGate()
  const socket = connection()
  assert.equal(gate.wait('L/P', 'one', randomUUID(), socket), undefined)
  const peers = Array.from({ length: 63 }, () => gate.wait('L/P', 'one', randomUUID(), connection()))
  assert(peers.every(p => p && p === peers[0]))
  t.mock.timers.tick(projectionLease - 1)
  await pending(peers[0])
  assert.equal(socket.listenerCount('close'), 1)
  gate.published('L/P', 'one')
  assert((await Promise.all(peers)).every(x => x === 'published'))
  assert.equal(socket.listenerCount('close'), 0)
  t.mock.timers.tick(draftBudget)
  assert.equal(socket.destroyed, false)
})

test('63 mixed drafts rebind once behind a connected stall and elect a single replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = projectionGate()
  const original = connection(), id = randomUUID()
  assert.equal(gate.wait('lib', 'one', id, original), undefined)
  const ready = Promise.withResolvers(), minutes = Promise.withResolvers()
  const gen = { eligible: [{ kind: 'minutes' }, { kind: 'card' }], valid: () => true }
  const primed = []
  const index = createIndex(gen, async (slot, pool, request, kind) => {
    primed.push(kind)
    if (kind === 'minutes') await minutes.promise
  })
  let clock = 0, builds = 0, completed = 0
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  async function advance(ms) {
    clock += ms
    t.mock.timers.tick(ms)
    await nextTurn()
  }
  const drafts = Array.from({ length: 63 }, (_, i) => advise(async control => {
    const socket = connection()
    try {
      control.checkScope(binding, { user: '/user', key: 'a'.repeat(64) })
      control.mark('request')
      const other = gate.wait('lib', 'one', randomUUID(), socket)
      if (other) {
        const status = await other
        if (status !== 'published') throw Error(status)
      } else {
        builds++
        await ready.promise
        gate.published('lib', 'one')
      }
      await index.start(i % 2 ? 'minutes' : 'card')
      completed++
      return { response: { headEventHash: 'one', suggestions: [] },
        diagnostic: { route: 'model', head: 'one', slot: 'W' } }
    } finally {
      socket.destroy()
    }
  }, pause, () => clock))
  await advance(15000)
  await advance(50) // first W backoff is 25–49 ms
  assert.equal(builds, 1)
  gate.abandoned('lib', 'one', id, true)
  original.destroy()
  ready.resolve()
  await nextTurn()
  assert.equal(completed, 32)
  assert.deepEqual(index.state(), { R: 'cold', minutes: 'building', card: 'ready' })
  minutes.resolve()
  const results = await Promise.all(drafts)
  assert.equal(completed, 63)
  assert.deepEqual(primed.sort(), ['card', 'minutes'])
  for (const { diagnostic } of results) {
    assert.deepEqual(diagnostic.retries, ['projection_lost'])
    assert.equal(diagnostic.retryDetails[0].elapsedMs, 15000)
    assert.equal(diagnostic.elapsedMs, clock)
  }
})

test('repeated stalls consume the original draft budget even when the last lease has time left', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = projectionGate()
  let elapsed = 0
  function spend(ms) {
    elapsed += ms
    t.mock.timers.tick(ms)
  }
  await assert.rejects(advise(async control => {
    control.checkScope(binding, { user: '/user', key: 'a'.repeat(64) })
    control.mark('request')
    const peer = connection()
    assert.equal(gate.wait('lib', 'one', randomUUID(), peer), undefined)
    const waiter = gate.wait('lib', 'one', randomUUID())
    try {
      spend(Math.min(control.remaining(), projectionLease))
      control.remaining()
      throw Error(await waiter)
    } finally {
      peer.destroy()
    }
  }, spend, () => elapsed), error => {
    assert.equal(error.message, 'service_deadline')
    assert.equal(error.diagnostic.attempts, 4)
    assert.deepEqual(error.diagnostic.retries, Array(3).fill('projection_lost'))
    assert.equal(error.diagnostic.elapsedMs, draftBudget)
    return true
  })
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
  assert.equal(await peer, 'projection_lost')
  assert.equal(socket.destroyed, false)
  assert.equal(take(), undefined)
  const successor = connection()
  assert.equal(gate.wait('L/P', 'one', randomUUID(), successor), undefined)
  const late = gate.wait('L/P', 'one', randomUUID())
  t.mock.timers.tick(1)
  await pending(late)
  assert.equal(socket.destroyed, true)
  assert(take())
  gate.published('L/P', 'one')
  assert.equal(await late, 'published')
  assert.equal(successor.destroyed, false)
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
