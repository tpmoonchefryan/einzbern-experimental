// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assessInterval, observeHead, summarizeIntervals } from '../eval/advisory-heads.mjs'

const heads = new Map(['a','b','c','d'].map(k => [k,k]))
const call = (before, head, after, valid = true, validRefs = true) => assessInterval({
  head, valid, ms:22, interval:{ before:{ ms:11, head:before }, after:{ ms:12, head:after }, totalMs:45 },
}, heads, validRefs)

test('independent proof needs the same library and project on both sides', async () => {
  const headEventHash = '1'.repeat(64)
  const scope = { projectId:'expected', workspaceId:'library:lab' }
  const read = async (projectId, change) => observeHead(async () => ({
    body:{ ...scope, headEventHash, projectId }, ...change,
  }), scope)
  assert.equal((await read('expected')).head, headEventHash)
  assert.equal((await read('foreign')).error, 'scope')
  for (const workspaceId of [undefined, '', 'library:other']) {
    const body = { projectId:'expected', workspaceId, headEventHash }
    assert.equal((await read('expected', { body })).error, 'scope')
    assert.equal((await observeHead(async () => ({ body }), null)).error, 'scope')
  }
  assert.equal((await read('expected', { error:'failed' })).error, 'missing')
  assert.equal((await read('expected', { body:{ projectId:'expected',headEventHash:'none' } })).error, 'missing')
  for (const error of ['missing', 'scope']) {
    const report = assessInterval({ interval:{ before:{ error, ms:0 }, after:{ head:'c', ms:1 }, totalMs:2 },
      valid:true, head:'c', ms:1 }, heads, true)
    assert.equal(report.evidence, error === 'scope' ? 'mismatch' : 'missing')
  }
})

test('a known head outside one draft interval still fails even in a changing batch', () => {
  assert.equal(call('a','a','a').evidence, 'verified')
  for (const head of ['a','b','c']) assert.equal(call('a',head,'c').evidence, 'changed')
  assert.equal(call('a','a','b',false).evidence, 'invalid')
  assert.equal(call('a','a','a',true,false).evidence, 'mismatch')
  for (const args of [['b','a','c'],['a','d','c'],['b','c','b'],['c','b','a'],['a','z','b'],
    ['z','a','c'],['z','z','z']]) assert.equal(call(...args).evidence, 'mismatch')
})

test('rechecks retain failures and count their actual readbacks and time', () => {
  const row = (first, repeat) => ({ ms:22, checked:repeat && { evidence:'verified',ms:22 },
    interval:{ first, repeat, elapsedMs:repeat ? 144 : 45 } })
  const same = call('b','b','b')
  const group = [row(same),row(call('a','b','c'),same),row(call('a','b','c')),
    row(call('b','a','c'),same),row(call('a','a','b',false),same),row(same,call('a','b','a'))]
  assert.deepEqual(summarizeIntervals(group), { total:6, first:{ verified:2,changed:2,mismatch:1,invalid:1 },
    repeat:{ verified:3,mismatch:1 }, rechecked:4, verified:2, failed:4, readbacks:20,
    p95FirstMs:45, p95ActiveMs:90, p95ElapsedMs:144 })
  assert.equal(summarizeIntervals([{}]), undefined)
  for (const bad of [{}, { ...group[0], ms:1 }, { ...group[1], checked:null },
    { ms:22, interval:{ first:same, elapsedMs:0 } }])
    assert.throws(() => summarizeIntervals([group[0], bad]))
})
