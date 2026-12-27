// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { completionWindows } from '../eval/completion-windows.mjs'

const cut = (seq, ...completedCaseIds) => ({ type:'cut', seq, completedCaseIds })
const ends = (id, pass = true) => [...'ABCD'].map(arm => ({ type:'end', case:id, arm, passed:pass,
  tokens:0, rework:0, violations:pass ? [] : ['obsolete'], evidence:'f'.repeat(64) }))
const request = (id, arm, tag) => ({ type:'request', case:id, arm, slot:'R', route:'model',
  trace:String(tag).padStart(64,'0'), head:'a'.repeat(64), ms:1 })

test('late finishers enter exactly once even when out of order across three cuts', async () => {
  const slow = ends(628, false), late = ends(1090)
  const rows = [...slow.slice(0,3), ...ends(630), cut(16,630),
    ...late.slice(2), slow[3], ...ends(1097,false), cut(32,1097,628,630),
    ...late.slice(0,2), cut(48,628,630,1090,1097), cut(64,1097,1090,630,628)]
  const result = await completionWindows(rows)
  assert.deepEqual(result.map(row => [row.partial, row.window.n, row.window.passed.D,
    row.window.obsolete.D, row.window.dRate, row.cumulative.passed.D]),
  [[1,1,1,0,1,1],[1,2,0,2,0,1],[0,1,1,0,1,2],[0,0,0,0,null,2]])
  assert.equal(result.at(-1).cumulative.completedDigest, result.at(-2).cumulative.completedDigest)
  assert(!JSON.stringify(result).includes('f'.repeat(64)))
})

test('refuse incomplete, duplicate, forged or regressing reports', async () => {
  const first = ends(1)
  await assert.rejects(completionWindows([]), /final checkpoint/)
  await assert.rejects(completionWindows(first), /final checkpoint/)
  await assert.rejects(completionWindows([...first,first[0],cut(1,1)]), /duplicate/)
  await assert.rejects(completionWindows([...first,cut(1,1,1)]), /repeated/)
  await assert.rejects(completionWindows([...first,cut(1,1),cut(2)]), /regressed/)
  await assert.rejects(completionWindows([...first,cut(1,1),cut(1,1)]), /non-increasing/)
  await assert.rejects(completionWindows([...first.slice(0,3),cut(1,1)]), /four-arm/)
  await assert.rejects(completionWindows([...first,cut(1,2)]), /four-arm/)
  await assert.rejects(completionWindows([...first,cut(1)]), /four-arm/)
  for (const invalid of [{ raw:'no' }, { arm:'E' }, { case:1.2 }, { evidence:'bad' },
    { violations:['other'] }, { violations:['guard','guard'] }, { passed:1 }])
    await assert.rejects(completionWindows([{ ...first[0], ...invalid },...first.slice(1),cut(1,1)]))
})

test('count actual calls separately from completed cases and from their completion window', async () => {
  const result = await completionWindows([
    request(1,'D',1), request(2,'D',2), request(3,'D',3),
    ...ends(2), cut(1,2), request(1,'D',4), ...ends(1), cut(2,1,2),
  ])
  assert.deepEqual(result.map(row => [row.window.n, row.window.calls.D, row.window.caseCalls.D,
    row.cumulative.calls.D, row.cumulative.caseCalls.D, row.partial]), [[1,3,1,3,1,2],[1,1,2,4,3,1]])
  assert.equal(result.reduce((sum,row) => sum + row.window.calls.D, 0), 4)
  const duplicate = request(1,'D',1)
  await assert.rejects(completionWindows([duplicate,duplicate,cut(1)]), /duplicate request/)
  await assert.rejects(completionWindows([...ends(1),duplicate,cut(1,1)]), /after arm end/)
  await assert.rejects(completionWindows([request(1,'A',1),cut(1)]), /request identity/)
})
