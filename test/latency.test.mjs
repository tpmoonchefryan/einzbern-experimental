// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { admission } from '../hosts/admission.mjs'
import { draftTickets, projectionGate } from '../hosts/projections.mjs'
import { recover } from '../hosts/recovery.mjs'
import { forAdvice } from '../policies/resident.mjs'
import { Resident } from '../runtime/resident.mjs'

test('admission closes once and bounds the entire set of partial frames', () => {
  const take = admission({ clients: 2, limit: 10, total: 14 })
  const a = take(), b = take()
  assert.equal(take(), undefined)
  assert(a.extend(9) && b.extend(5))
  for (const bad of [-2, NaN, 0.5, Infinity, 1]) assert(!a.extend(bad))
  b.release()
  b.release()
  assert(!b.extend(0))
  assert(a.extend(1) && !a.extend(1))
  const c = take()
  assert(c.extend(4) && !c.extend(1))
  assert.equal(take(), undefined)
  a.release()
  assert(c.extend(6))
  c.release()
  const normal = admission()
  const all = Array.from({length:64}, () => normal())
  assert(all.every(s => s.extend(1024)))
  assert.equal(normal(), undefined)
  all.forEach(s => s.release())
  assert(normal())
})

test('a publication only wakes its own scope and epoch, even across many waiters', async () => {
  const gate = projectionGate()
  const next = (key, epoch) => gate.wait(key, epoch, randomUUID())
  assert.equal(next('L/P','old'), undefined)
  const followers = Array.from({length:62}, () => next('L/P','old'))
  assert(followers.every(p => p && p === followers[0]))
  assert.equal(next('L/Q','old'), undefined)
  assert.equal(next('M/P','old'), undefined)
  assert.equal(next('L/P','new'), undefined)
  const others = [['L/Q','old'],['M/P','old'],['L/P','new']].map(k => next(...k))
  gate.published('L/P','old')
  assert((await Promise.all(followers)).every(x => x === 'published'))
  assert.equal(await Promise.race([...others, Promise.resolve('open')]), 'open')
  gate.published('L/Q','old')
  gate.published('M/P','old')
  gate.published('L/P','new')
  assert((await Promise.all(others)).every(x => x === 'published'))
})

test('a failed or expired leader never admits a stale or cross-owner publication', async () => {
  const gate = projectionGate({ capacity:1, timeout:10 })
  const first = randomUUID(), second = randomUUID()
  assert.equal(gate.wait('s','v',first), undefined)
  assert.equal(gate.wait('s','v2',second), undefined)
  assert.equal(gate.wait('s','v2',randomUUID()), undefined)
  const prior = gate.wait('s','v',randomUUID())
  gate.abandoned('s','v',first,true)
  assert.equal(await prior, 'snapshot_changed')
  assert.equal(gate.wait('s','v',second), undefined)
  const later = gate.wait('s','v',randomUUID())
  gate.abandoned('s','v',first,true)
  gate.abandoned('s','v2',second,true)
  assert.equal(await Promise.race([later, Promise.resolve('open')]), 'open')
  gate.abandoned('s','v',second,false)
  assert.equal(await later, 'projection_lost')
  assert.equal(gate.wait('s','v',first), undefined)
  const last = gate.wait('s','v',randomUUID())
  await delay(20)
  assert.equal(await last, 'projection_lost')
  assert.equal(gate.wait('s','v',second), undefined)
  gate.published('s','v')
})

test('lost publication rebinds W within its existing budget and hides input text', async t => {
  const env = process.env.EMX_DIAGNOSTIC
  t.after(() => {
    if (env === undefined) delete process.env.EMX_DIAGNOSTIC
    else process.env.EMX_DIAGNOSTIC = env
  })
  const binding = { libraryId:'lib', libraryPath:'/lib', entry:{ projectId:'p', projectPath:'/work' } }
  const options = { pause() {}, now: (() => { let n = 0; return () => ++n })() }
  for (const slot of ['R','warm','W']) {
    let checked = 0
    await assert.rejects(recover(slot, ctrl => {
      ctrl.checkScope(binding, {user:'/personal'})
      checked++
      throw Error('projection_lost')
    }, options), /projection_lost/)
    assert.equal(checked, slot === 'W' ? 4 : 1)
  }
  for (const profile of ['0','1']) {
    process.env.EMX_DIAGNOSTIC = profile
    let attempts = 0
    const {diagnostic} = await recover('W', ctrl => {
      ctrl.checkScope(binding, {user:'/personal'})
      ctrl.mark('request')
      if (!attempts++) throw Error('projection_lost')
      ctrl.mark('/private_draft')
      ctrl.mark('verify')
      return {diagnostic:{route:'model'}}
    }, options)
    assert.deepEqual(diagnostic.retries, ['projection_lost'])
    assert.equal(Boolean(diagnostic.timings), profile === '1')
    assert(!JSON.stringify(diagnostic).match(/private_draft|personal|\/lib|\/work/))
    if (diagnostic.timings) {
      assert(diagnostic.timings.unknown > 0)
      assert(Object.values(diagnostic.timings).every(ms => Number.isFinite(ms) && ms >= 0))
    }
  }
})

test('a changed proof can cancel earlier W work only once in the matching generation', () => {
  const tickets = draftTickets()
  const older = { epoch:'old' }, peer = { epoch:'old' }, fresh = { epoch:'fresh' }
  const a = tickets.open(older), b = tickets.open(older)
  const c = tickets.open(peer), d = tickets.open(fresh)
  tickets.cancel(undefined, 'old','fresh')
  tickets.cancel(older, 'other','fresh')
  tickets.cancel(older, 'old','old')
  assert(a() && b() && c() && d())
  tickets.cancel(older, 'old','fresh')
  assert(!a() && !b() && c() && d())
  const later = tickets.open(older)
  tickets.cancel(older, 'old','fresh')
  tickets.cancel(fresh, 'old','fresh')
  assert(!a() && !b() && c() && d() && later())
})

test('only fresh, same-scope W inventories can extend a snapshot race', async () => {
  const binding = { libraryId:'lib', libraryPath:'/lib', entry:{ projectId:'p', projectPath:'/work' } }
  const race = (slot, { epoch = n => n, success, changed, fail, timeout } = {}) => {
    let tick = 0, n = 0
    return recover(slot, ctrl => {
      const key = epoch(++n)?.toString(16).padStart(64, '0')
      ctrl.checkScope(binding, {user: changed === n ? '/other' : '/personal', key})
      if (success === n) return {diagnostic:{route:'model'}}
      if (timeout === n) tick = 60000
      const error = Error(n >= 4 && fail || 'snapshot_changed')
      // The bridge and recovery policy may inspect the same error. Checking
      // retryability must not spend a second attempt or consume progress.
      assert.equal(ctrl.retryable(error), ctrl.retryable(error))
      throw error
    }, { pause(ms) { assert(ms >= 25 && ms < 400); tick += ms }, now: () => tick })
  }
  const { diagnostic } = await race('W',{ success: 16 })
  assert.equal(diagnostic.attempts, 16)
  assert.equal(diagnostic.retries.length, 15)
  assert(!JSON.stringify(diagnostic).match(/personal|[a-f0-9]{64}/u))
  const stopped = (count, reason='snapshot_changed') =>
    e => e.message === reason && e.diagnostic.attempts === count && e.diagnostic.retries.length === count - 1
  await assert.rejects(race('W'), stopped(16))
  for (const epoch of [() => 0, n => n % 2, () => undefined, () => 'x', n => n === 4 ? 1 : n])
    await assert.rejects(race('W',{ epoch }), stopped(4))
  for (const fail of ['unsafe_source','inactive','EPIPE','projection_lost','invalid_advice'])
    await assert.rejects(race('W',{ fail }), stopped(4,fail))
  await assert.rejects(race('W',{ changed: 5 }), stopped(5,'scope_mismatch'))
  await assert.rejects(race('W',{ timeout: 6 }), stopped(6,'service_deadline'))
  for (const slot of ['R','warm']) await assert.rejects(race(slot), stopped(4))
})

test('writer checks expiration and disconnects at dequeue, without dispatching to Python', async () => {
  const runtime = new Resident(null, { adviceOnly: true })
  let live = true
  const order = []
  const schedule = reason => runtime.projected('W', 'lib/proj', [], 'query', new Date().toISOString(),
    randomUUID(), [], 'minutes', { check() {
      assert(!live)
      order.push(reason)
      throw Error(reason)
    } })
  const calls = ['snapshot_changed', 'service_closed', 'inactive'].map(schedule)
  live = false
  const results = await Promise.allSettled(calls)
  assert.deepEqual(order, ['snapshot_changed', 'service_closed', 'inactive'])
  assert.deepEqual(results.map(r=>r.reason.message), order)
  await assert.rejects(runtime.projected('R','lib/proj',[],'query',new Date().toISOString(),
    randomUUID()), /request_mismatch/)
  await assert.rejects(runtime.projected('W','lib/proj',[],'query',new Date().toISOString(),
    randomUUID(), [], 'card'), /missing_run/)
  runtime.close()
})

test('advice pools never cross a generation, kind or user scope', () => {
  const rows = [{kind:'minutes',ref:'m'}, {kind:'card',ref:'c'}, {kind:'card',ref:'u',scope:'user'}]
  const old = {eligible: rows}
  const minutes = forAdvice(old, 'minutes')
  assert(Object.isFrozen(minutes))
  assert.deepEqual(minutes, [rows[0]])
  assert.deepEqual(forAdvice(old, 'card'), [rows[1]])
  assert.equal(minutes, forAdvice(old, 'minutes'))
  assert.notEqual(minutes, forAdvice({eligible:rows}, 'minutes'))
  assert.throws(() => forAdvice(old, 'R'), /invalid_write_kind/)
})
