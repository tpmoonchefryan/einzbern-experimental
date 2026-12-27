// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readPerformance } from '../scripts/reader-performance.mjs'

const url = new URL('../.baselines/einzbern/dist/build/packages/protocol/src/index.js', import.meta.url)
const source = readFileSync(url, 'utf8')
const original = await import(url)

async function variant(command, { bundled = false } = {}) {
  // A data URL allows an independent module instance without modifying any baseline.
  const input = bundled ? source.replaceAll('.sort(compareCanonicalText)',
    '.sort(canonical_order_mjs_1.compareCanonicalText)') +
    '\nconst canonical_order_mjs_1 = { compareCanonicalText };\n' : source
  const esm = (command ? readPerformance(input, bundled) : source)
    .replaceAll(/from "(\.[^"]+)"/gu, (_, spec) => 'from "' + new URL(spec, url).href + '"')
    .replace('includes(process.argv[2])', 'includes(' + JSON.stringify(command) + ')') +
    '\nexport { assertExactFields }\n'
  return import('data:text/javascript;base64,' + Buffer.from(esm).toString('base64'))
}

function outcome(f) {
  try { return { ok: true, value: f() } }
  catch (error) { return { ok: false, name: error.name, code: error.code, message: error.message } }
}

test('a build refuses a changed protocol source or a missing CLI anchor', () => {
  assert.throws(() => readPerformance(source + ' ', false), /unverified protocol reader/)
  assert.throws(() => readPerformance('export default 1', true), /reader shape changed/)
  assert.throws(() => readPerformance(source.replace('const fields = Object.keys(event)',
    'const fields = Reflect.ownKeys(event)'), true), /reader shape changed/)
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

test('short records and the stack fallback share cycle checks but never reuse child values', async () => {
  const readers = await Promise.all(['recall', 'emx-warm', 'emx-advise', 'rule-install'].map(variant))
  function check(value) {
    const want = outcome(() => original.canonicalJson(value))
    for (const impl of readers) assert.deepEqual(outcome(() => impl.canonicalJson(value)), want)
  }
  for (const depth of [22, 23, 24, 25, 48, 10001]) {
    const ref = { x: 1, z: [null, false, '𝄞'] }
    const chain = [ref]
    for (let i = 0; i < depth; i++) chain.push(i % 2 ? [chain[i]] : { child: chain[i] })
    const root = chain.at(-1)
    check(root)
    check([root, root])
    ref.x = root
    check(root)
    ref.x = chain[1]
    check(root)
    ref.x = -0
    check(root)
  }
  const shared = JSON.parse('{"__proto__":{},"constructor":null,"":0}')
  const record = { a: shared, b: [shared] }
  for (const item of [1, Infinity, NaN, 1.25, undefined, 0n, new Date(0), Object.create(null),
    [,,], '\ud800', '\0', JSON.parse('{"\\u0000":"value"}'), true]) {
    shared['\0'] = item
    check(record)
  }
})

test('each branch captures children in pinned access order before visiting descendants', async () => {
  function observed(impl) {
    const calls = []
    function watch(value, name) {
      return new Proxy(value, { get(obj, key) {
        calls.push([name, key])
        return obj[key]
      } })
    }
    const leaf = watch({ '😀': 3, '字': 4, '\uFFFF': 5 }, 'leaf')
    const record = watch({ a: watch([1, leaf], 'array'), b: leaf, c: 0 }, 'record')
    return [impl.canonicalJson(record), calls]
  }
  const expected = observed(original)
  for (const cmd of ['recall', 'emx-warm', 'emx-advise', 'work-create'])
    assert.deepEqual(observed(await variant(cmd)), expected)
})

test('already parsed objects still need exact bytes, complete numbers and scalar ordering', async () => {
  const variants = await Promise.all(['recall', 'emx-advise', 'minutes-record'].map(variant))
  const raw = ['-0\n', '1.0\n', 'true\n', 'false\n', 'null\n', '1e309\n', '9007199254740993\n',
    '"\\u0061"\n', '{"x":1,"x":2}\n', '{"a":[1,2],"a":1}\n', '{"b":1,"a":0}\n',
    '{"😀":1,"\ue000":2}\n', '{"\ue000":2,"😀":1}\n', '{"toJSON":null,"x":1}\n',
    '{"__proto__":true}\n', '{"1":1,"10":2,"2":3}\n', '{"1":1,"2":3,"10":2}\n',
    '{"\\udc00":0}\n', '"\udc00"\n', '[1]\r\n', '[1]\n\n', '\uFEFF{}\n',
    '['.repeat(512) + '0' + ']'.repeat(512) + '\n']
  for (let i = 0; i < 2049; i++) {
    const name = 'key-' + i + '"\\\t' + '列'.repeat(i % 72)
    const item = { a:[false, true, null, i, -i], [name]:{ field:'\u2028\n😀' }, z:'end' }
    const canonical = original.canonicalJson(item)
    raw.push(canonical, canonical.replace('false', ' false'))
    for (const impl of variants) assert.equal(impl.canonicalJson(item), canonical)
  }
  for (const text of raw) {
    const expected = outcome(() => original.assertCanonicalJson(text))
    for (const impl of variants) assert.deepEqual(outcome(() => impl.assertCanonicalJson(text)), expected)
  }
})

test('exact field checks preserve malformed-key and unexpected-field diagnostics', async () => {
  const [base, ...variants] = await Promise.all([null, 'emx-warm', 'recall', 'work-create'].map(variant))
  const fields = [['a','b'], ['12','5','b'], ['\u0000x','\u2028'], ['\ud800'], ['\udfff'],
    ['\ue000','😀'], ['__proto__','constructor','prototype'], ['e\u0301','é'], ['汉','字']]
  for (const keys of fields) for (const value of [Object.fromEntries(keys.map(k => [k, 0])), null, []]) {
    for (const expected of [keys, keys.toReversed(), [...keys, 'extra'], keys.slice(1)]) {
      const read = impl => outcome(() => impl.assertExactFields(value, Object.freeze(expected), 'test'))
      const prior = read(base)
      for (const impl of variants) assert.deepEqual(read(impl), prior)
    }
  }
})

test('field membership preserves all independent record checks in both stream formats', async () => {
  const readers = await Promise.all([
    variant('emx-advise'), variant('emx-warm'), variant('recall'), variant('work-create'),
    ...['rule-list', 'recall-read', 'minutes-record'].map(command => variant(command, { bundled:true })),
  ])
  const deviceId = '1'.repeat(32)
  const streamId = original.deriveStreamId('library:field-check', deviceId)
  const hex = 'a'.repeat(64)
  function *shapes(item) {
    const pairs = Object.entries(item)
    yield Object.fromEntries(pairs.toReversed())
    yield Object.assign(Object.create(null), item)
    yield Object.defineProperty({ ...item }, 'ignored', { value: true })
    yield { ...item, [Symbol('ignored')]: true }
    for (const [name, value] of pairs) {
      const other = { ...item }
      delete other[name]
      yield other
      for (const field of ['extra', '__proto__', 'x\0y', '😀', '\ud800']) yield { ...other, [field]: value }
    }
    yield { ...item, extra: true }
  }
  for (const legacy of [false, true]) {
    const schema = legacy ? original.LEGACY_EVENT_SCHEMA_VERSION : original.EVENT_SCHEMA_VERSION
    const id = legacy ? original.deriveLegacyEventId : original.deriveEventId
    const expected = { streamId, deviceId, eventId: n => id(streamId, n) }
    const make = (sequence, priorHash) => ({ id: expected.eventId(sequence), streamId, sequence,
      priorHash, occurredAt:'2026-02-28T18:14:37Z', payload:['☃', { seq:sequence }],
      ...(legacy ? {} : { clock:sequence, deviceId }) })
    const first = original.createEvent(make(1, null), schema)
    const input = make(2, first.eventHash)
    const second = original.createEvent(input, schema)
    const fields = original.eventInputFields(schema)
    assert.equal(new Set(fields).size, fields.length)
    assert(fields.every(s => /^[A-Za-z]+$/u.test(s)))
    for (const item of shapes(input)) {
      const create = impl => outcome(() => impl.createEvent(item, schema))
      const prior = create(original)
      for (const impl of readers) assert.deepEqual(create(impl), prior)
    }
    const edits = [{ id:first.id }, { occurredAt:'2026-02-29T00:00:00Z' }, { sequence:3 },
      { streamId:'stream:other' }, { schemaVersion:'invalid' }, { payload:[] }, { payloadHash:hex },
      { eventHash:hex }, { clock:1 }, { deviceId:'2'.repeat(32) }]
    const wrongPrior = original.createEvent(make(2, hex), schema)
    assert.equal(original.findStreamChainBreak([first, second], expected), null)
    assert.equal(original.findStreamChainBreak([first, wrongPrior], expected).kind, 'priorHash')
    for (const evt of [...shapes(second), wrongPrior, ...edits.map(e => ({ ...second, ...e }))]) {
      const events = [first, evt]
      const validate = impl => outcome(() => impl.validateStreamChain(events, expected))
      const prior = validate(original)
      const broken = original.findStreamChainBreak(events, expected)
      for (const impl of readers) {
        assert.deepEqual(impl.findStreamChainBreak(events, expected), broken)
        assert.deepEqual(validate(impl), prior)
      }
    }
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
