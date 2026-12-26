// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readPerformance } from '../scripts/reader-performance.mjs'

const url = new URL('../.baselines/einzbern/dist/build/packages/protocol/src/index.js', import.meta.url)
const source = readFileSync(url, 'utf8')
const original = await import(url)

async function variant(command) {
  // A data URL allows an independent module instance without modifying any baseline.
  const esm = readPerformance(source, false)
    .replaceAll(/from "(\.[^"]+)"/gu, (_, spec) => 'from "' + new URL(spec, url).href + '"')
    .replace('includes(process.argv[2])', 'includes(' + JSON.stringify(command) + ')')
  return import('data:text/javascript;base64,' + Buffer.from(esm).toString('base64'))
}

function outcome(f) {
  try { return { ok: true, value: f() } }
  catch (error) { return { ok: false, name: error.name, code: error.code, message: error.message } }
}

test('a build refuses a changed protocol source or a missing CLI anchor', () => {
  assert.throws(() => readPerformance(source + ' ', false), /unverified protocol reader/)
  assert.throws(() => readPerformance('export default 1', true), /reader shape changed/)
})

test('readers and write commands preserve exact scalar ordering, escapes, cycles and rejection reasons', async () => {
  const versions = await Promise.all(['emx-warm', 'emx-advise', 'recall', 'minutes-record'].map(variant))
  const cycle = {}
  cycle.parent = cycle
  const shared = { item: { a: '雪山', b: 42 } }
  const samples = [cycle, undefined, new Date(0), new Set(), null, true, 1n, NaN, Infinity, 1.5,
    Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER, -0, ['text', , 1], [shared, shared],
    { a: [undefined] }, { '\ud800': 'invalid key' }, 'invalid \udc00', { index: ['😀', '\ud800'] },
    Object.fromEntries(['10', '2', '1', '中文', 'A', 'a', '\r', '\u0000', '__proto__', 'é', 'e\u0301',
      '\uD7FF', '😀', '\uE000', '\u{10000}', '\u{10FFFF}', '\uFFFF', '字'].map(s => [s, [s, 1]]))]
  for (let n = 0; n < 1024; n++) {
    const t = String.fromCodePoint((n * 32003) % 0x110000)
    const x = String.fromCodePoint((n * 7907 + 50) % 0xfffe)
    samples.push({ [t]: [x, 'a\nb', n], [x]: true, '〆': '汉', z: { id: -n }, '2': false, '11': 1 })
  }
  for (const item of samples) {
    const expected = outcome(() => original.canonicalJson(item))
    for (const impl of versions)
      assert.deepEqual(outcome(() => impl.canonicalJson(item)), expected)
  }
  for (const raw of ['{}\n', '{"x":0,"x":0}\n', '{}', '{"2":0,"10":2}\n', '{"a":"\\ud800"}\n', '[1.2]\n']) {
    const expected = outcome(() => original.assertCanonicalJson(raw))
    for (const impl of versions)
      assert.deepEqual(outcome(() => impl.assertCanonicalJson(raw)), expected)
  }
})

test('only a successful exact timestamp spelling is reused within one reader', async () => {
  const fast = await variant('emx-warm')
  const invalid = [null, 0, {}, 'invalid', '2025-02-29T12:30:31Z', '2024-12-31T23:59:60Z',
    '2000-01-01T00:00:00.1234567890Z', '2000-01-01T00:00:00+24:00', '2000-02-29T00:00:00Z ']
  const valid = ['0000-02-29T23:59:59.9Z', '1969-12-31T23:59:59.999999999Z',
    '2024-02-29T00:00:00+05:45', '2024-02-29T00:00:00-05:45',
    '2024-02-29T00:00:00.000000001Z', '9999-12-31T23:59:59Z']
  const check = value => assert.deepEqual(outcome(() => fast.parseStrictInstant(value)),
    outcome(() => original.parseStrictInstant(value)))
  for (const v of invalid) assert.equal(outcome(() => fast.parseStrictInstant(v)).ok, false)
  for (const v of [...valid, ...invalid, ...valid, ...invalid]) check(v)
  for (let i = 0; i < 9000; i++) check('2025-01-10T12:34:56.' + String(i).padStart(9, '0') + 'Z')
  for (const v of [...valid, ...invalid]) check(v)
})
