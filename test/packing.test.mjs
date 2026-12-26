import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pack, recallPool } from '../engine/recall.mjs'

const card = (ref, title) => ({ ref, title, text: 'Unused body', bytes: 1 })
const cards = [card('long', '中'.repeat(600)), card('short', 'OK'), card('mixed', '中  英🚀')]
const { hits } = recallPool(cards, 'Unused')

test('an oversized first record never displaces a fitting later record', () => {
  const output = pack(hits, ['long', 'short'], 1600)
  assert.deepEqual(output.refs, ['short'])
  assert.equal(output.decisions[0].reason, 'over_budget')
  assert.equal(output.bytes, Buffer.byteLength('card · short · OK · short'))
})

test('prefixes and one inter-line separator count at an exact UTF-8 boundary', () => {
  const text = '项目 · card · short · OK · short\n项目 · card · mixed · 中 英🚀 · mixed'
  const required = Buffer.byteLength(text)
  const refs = ['short', 'long', 'mixed']
  const exact = pack(hits, refs, required, '项目 · ')
  assert.deepEqual(exact.refs, ['short', 'mixed'])
  assert.equal(exact.bytes, required)
  assert.equal(exact.decisions.at(-1).remaining, 0)
  assert.deepEqual(pack(hits, refs, required - 1, '项目 · ').refs, ['short'])
})

test('zero budget, all oversized or no hits never invent a delivery', () => {
  assert.equal(pack(hits, ['long', 'short'], 0).bytes, 0)
  assert.deepEqual(pack(hits, ['long'], 1600).refs, [])
  assert.deepEqual(pack(hits, [], 1600).refs, [])
})

test('two decisions in one minutes record retain their distinct refs and titles', () => {
  const items = [card('minutes:one#D1', '原事项'), card('minutes:one#D3', '另一个决定')]
  const { hits } = recallPool(items, 'minutes:one#D3')
  const output = pack(hits, ['minutes:one#D3'], 1600)
  assert.equal(output.bytes, Buffer.byteLength('minutes · minutes:one · 另一个决定 · minutes:one#D3'))
})

test('ambiguous refs, unknown refs and invalid limits fail closed', () => {
  assert.throws(() => pack(hits, ['short', 'short'], 1600), /invalid_pack_refs/)
  assert.throws(() => pack(hits, ['other'], 1600), /invalid_pack_refs/)
  for (const budget of [-1, NaN, 0.4, Infinity]) {
    assert.throws(() => pack(hits, [], budget), /invalid_budget/)
  }
})
