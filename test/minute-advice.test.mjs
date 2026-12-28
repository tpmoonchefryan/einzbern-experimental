// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { minuteSuggestions } from '../policies/advice.mjs'

const clause = (id, title, text) => ({ ref: 'minutes:' + id + '#D1', title, text, kind: 'minutes', status: 'valid' })

function select(rows, query) {
  const ranked = rows.map(({ ref }, i) => ({ ref, score: [10.20935, 7.00842, 4.26892][i] }))
  return minuteSuggestions(rows, query, rows.map(row => row.ref), { ranked, abstain: false })
}

test('changing only the day of an unrelated decision does not change its support', () => {
  const lake = clause('lake', '湖区样品归档', '湖区样品须在周三归档。')
  const feed = clause('feed', '雏鸟喂食记录', '救助站使用独立餐单。')
  for (const day of ['周三', '周四']) {
    const pump = clause('pump', '循环泵检修', '循环泵须在' + day + '检修。')
    assert.deepEqual(select([lake, pump, feed], lake.text), [lake.ref])
    assert.deepEqual(select([pump, lake, feed], '湖区样品归档和循环泵检修'), [pump.ref, lake.ref])
  }
})

test('a common template and agenda cannot substitute for a topic in the decision body', () => {
  const title = '实验室设备校准'
  for (const template of ['应于每星期一上午九点之前完成', '必须按规定及时进行', '定于2026年4月12日 08:30',
    '每月最后一天需要', '应按统一要求完成', '每周一上午例行']) {
    const query = title + template + '登记。'
    const other = clause('garden', title, '温室花卉' + template + '浇灌。')
    const related = clause('meter', title, '实验室设备改为次日校准。')
    assert.deepEqual(select([other], query), [])
    assert.deepEqual(select([other, related], query), [related.ref])
  }
  const transfer = clause('transfer', '运输记录', '记录最新的交付编号。')
  assert.deepEqual(select([transfer], '运输记录审核'), [transfer.ref])
})

test('numbers in equipment names, scores and durations remain distinct from a schedule', () => {
  for (const [key, other] of [['3号泵', '4号泵'], ['二号仓', '四号仓'], ['九十分', '八十分'], ['三十秒', '五十秒']]) {
    const target = clause('target', '周期检查', key + '须在周一核对。')
    const unrelated = clause('other', '周期检查', other + '须在周一核对。')
    assert.deepEqual(select([unrelated, target], key), [target.ref], key)
  }
})

test('scheduled decisions retain topic evidence in either order and reject time alone', () => {
  const shift = ' every Monday morning at 08:30.'
  const gate = clause('gate', 'Safety review', 'Inspect the entrance gate' + shift)
  const audit = clause('audit', 'Safety review', 'Audit warehouse receipts' + shift)
  const pool = [gate, audit]
  assert.deepEqual(select(pool, 'Photograph the entrance gate' + shift), [gate.ref])
  assert.deepEqual(select(pool, 'Restock first aid supplies' + shift), [])
  assert.deepEqual(select(pool, 'Warehouse receipts and entrance gate'), [gate.ref, audit.ref])
  assert.deepEqual(select(pool.toReversed(), 'Warehouse receipts and entrance gate'), [audit.ref, gate.ref])
})
