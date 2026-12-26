// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adviceWorkers } from '../hosts/writers.mjs'
import { createIndex } from '../policies/availability.mjs'

function testWorkers() {
  let t = 0, created = 0
  const timers = new Set()
  const workers = adviceWorkers(() => ({ id: ++created, running: true, close() { this.running = false } }), {
    now: () => t,
    timer(fn, ms) {
      const handle = { fn, until: t + ms, unref() {} }
      timers.add(handle)
      return handle
    },
    cancel(handle) { timers.delete(handle) },
  })
  function advance(ms) {
    t += ms
    for (const handle of [...timers]) {
      if (handle.until > t) continue
      timers.delete(handle)
      handle.fn()
    }
  }
  return { workers, advance, timers }
}

test('ordinary workers expire independently after 45 seconds and an explicit warm lasts three minutes', async () => {
  const { workers, advance, timers } = testWorkers()
  const minute = await workers.run('minutes', r => r)
  advance(20000)
  const card = await workers.run('card', r => r)
  assert.notEqual(card.id, minute.id)
  advance(25000)
  assert.deepEqual(workers.status(), { minutes: false, card: true })
  assert(!minute.running)
  workers.retain()
  advance(60000)
  assert(card.running)
  assert.equal(card, await workers.run('card', r => r))
  advance(119999)
  assert(card.running)
  advance(1)
  assert(!card.running)
  assert.equal(timers.size, 0)
  await assert.rejects(workers.run('other', () => {}), /invalid_write_kind/)
  workers.close()
  await assert.rejects(workers.run('minutes', () => {}), /service_closed/)
})

test('late expiration cannot close queued calls or another worker and shutdown leaves no timer', async () => {
  const { workers, advance, timers } = testWorkers()
  const card = await workers.run('card', r => r)
  const [expired] = timers
  const wait = Promise.withResolvers()
  const current = workers.run('card', () => wait.promise)
  await assert.rejects(workers.run('card', async () => { throw Error('busy') }), /busy/)
  expired.fn()
  advance(500000)
  assert.equal(timers.size, 0)
  assert(card.running)
  workers.close()
  wait.resolve()
  await current
  assert(!card.running)
  assert.equal(timers.size, 0)
})

test('refresh rebuilds only a ready index once and retains a single promise during reloading', async () => {
  const wait = Promise.withResolvers()
  let calls = 0
  const gen = { eligible: [{ kind: 'minutes', status: 'valid' }], valid: () => true }
  const index = createIndex(gen, async () => { if (++calls > 1) await wait.promise })
  await index.start('minutes')
  await index.start('minutes')
  assert.equal(calls, 1)
  const renewed = index.start('minutes', true)
  assert.equal(index.state().minutes, 'building')
  assert.equal(index.start('minutes', true), renewed)
  assert.equal(index.start('minutes'), renewed)
  wait.resolve()
  await renewed
  assert.equal(calls, 2)
  assert.deepEqual(index.state(), { R: 'cold', minutes: 'ready', card: 'cold' })
})
