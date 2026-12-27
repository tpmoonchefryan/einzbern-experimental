// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { availabilityReader, emxAvailability, helper } from '../scripts/darwin-availability.mjs'
import { classifyDarwinFileAvailability as classify } from '../.baselines/einzbern/dist/build/packages/core/src/source-verification-native.js'

const core = new URL('../.baselines/einzbern/dist/build/packages/core/src/', import.meta.url)
const flags = Buffer.from('0500000006000c8a00000000000000000002000000020000', 'hex')
function request(paths) {
  return JSON.stringify({ preflight:true, fileAttributes:flags.toString('base64'),
    files:paths.map(path => ({ path })) })
}
function file(bits) {
  const data = Buffer.alloc(96)
  flags.copy(data)
  data.writeUInt32LE(data.length)
  data.writeUInt32LE(bits, 36)
  return { file:{ result:0, bytes:data.toString('base64') } }
}
const available = file(0), dataless = file(0x40000000), unknown = { file:{ result:1, bytes:null } }
const schemaVersion = 'einzbern.darwin-source-identity.v1'
const reply = (...files) => ({ schemaVersion, preflight:true, ioPolicyResult:0, files })
const completed = result => ({ status:0, stdout:JSON.stringify(result), stderr:'' })

test('Darwin preflight preserves both known file states and the authority of the original classifier', () => {
  const paths = ['/private/a "quoted" source', '/private/分段\nfile']
  const payload = request(paths)
  let called = 0
  for (const input of [reply(available, available), reply(available, dataless), reply(dataless, unknown)]) {
    const runs = [], observations = []
    const got = emxAvailability(payload, 2, helper, (...args) => {
      runs.push(args)
      return completed(input)
    }, (...args) => observations.push(args), classify)
    assert.deepEqual(got, input)
    assert.equal(runs.length, 1)
    const [binary, args, options] = runs[0]
    assert.equal(binary, '/usr/bin/ruby')
    assert.deepEqual(args, ['--disable-gems', '--disable-rubyopt', '-e', helper])
    assert.deepEqual(options.env, { PATH:'/usr/bin:/bin', LC_ALL:'C' })
    assert.equal(options.input, payload)
    assert.equal(options.cwd, '/')
    assert.equal(options.stdio, 'pipe')
    assert.equal(options.timeout, 1500)
    assert.equal(observations.length, 1)
    assert.equal(observations[0][1], Buffer.byteLength(payload))
    called++
  }
  assert.equal(called, 3)
  assert.deepEqual([available, dataless, unknown].map(x => classify(x.file)), ['available','dataless','unknown'])
})

test('an unavailable or malformed probe returns to JXA and never asserts a successful read', () => {
  const input = request(['/private/file'])
  const good = completed(reply(available))
  for (const bad of [completed(reply()), completed(reply(unknown)), completed(reply(available, available)),
    completed(reply({ file:{ result:0, bytes:'aA==' } })), completed(null), completed(reply(null)),
    ...[{ ioPolicyResult:-1 }, { ioPolicyResult:'0' }, { preflight:false }, { schemaVersion:'other' },
      { files:'available' }].map(override => completed({ ...reply(available), ...override })),
    { ...good, status:1 }, { ...good, signal:'SIGTERM' }, { ...good, error:new Error() }, { ...good, stdout:'{' }]) {
    assert.equal(emxAvailability(input, 1, helper, () => bad, () => {}, classify), undefined)
  }
  assert.equal(emxAvailability(input, 1, helper, () => { throw Error('missing') }, () => {}, classify), undefined)
  let calls = 0
  for (const [n, body] of [[0, input], [65, input], [1, '中'.repeat(50000)]])
    assert.equal(emxAvailability(body, n, helper, () => calls++, () => {}, classify), undefined)
  assert.equal(calls, 0)
})

test('only an existing Darwin availability preflight in a pinned local reader can opt in', () => {
  const source = readFileSync(new URL('source-verification-native.js', core), 'utf8')
  const patched = availabilityReader(source, false)
  const guard = 'if (preflight === true && process.platform === "darwin" && ["emx-advise","emx-warm","recall"].includes(process.argv[2]))'
  assert(patched.includes(guard))
  assert(patched.indexOf(guard) < patched.indexOf('spawnSync("/usr/bin/osascript"'))
  assert(patched.endsWith(source.slice(source.indexOf('async function queryDarwinAvailability('))))
  assert.throws(() => availabilityReader(source + ' ', false), /unverified/)
  assert.throws(() => availabilityReader(source, true), /shape/)
  const combined = source.replace('spawnSync("/usr/bin/osascript"', '(0, node_child_process_1.spawnSync)("/usr/bin/osascript"')
  const cli = availabilityReader(combined, true)
  assert(cli.includes('["rule-list","recall-read"].includes(process.argv[2])'))
  assert.throws(() => availabilityReader(combined.replace('files, true);', 'files, false);'), true), /shape/)
})

test('on Darwin compare all packed metadata bytes with the original helper', {
  skip:process.platform !== 'darwin' || !existsSync('/usr/bin/ruby'),
}, t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-availability-'))
  try {
    const root = realpathSync(temp.path)
    const paths = Array.from({ length:64 }, (_, i) => join(root, '分段 "文件" ' + i + '.ndjson'))
    for (const [i, name] of paths.entries()) writeFileSync(name, 'row\n'.repeat(i))
    const jxa = readFileSync(new URL('darwin-source-identity.mjs', core), 'utf8')
    for (const n of [1, 64]) {
      const payload = request(paths.slice(0, n))
      const original = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-', payload],
        { input:jxa, encoding:'utf8', timeout:5000, maxBuffer:65536 + n * 24576 })
      assert.equal(original.status, 0)
      const expected = JSON.parse(original.stdout)
      if (expected.ioPolicyResult !== 0 || !expected.files.every(v => classify(v.file) === 'available'))
        return t.skip('filesystem does not expose the required file attributes')
      const candidate = emxAvailability(payload, n, helper, spawnSync, () => {}, classify)
      assert.deepEqual(candidate, expected)
    }
    const bad = ['/relative\0input', 'relative']
    for (const name of bad)
      assert.equal(emxAvailability(request([name]), 1, helper, spawnSync, () => {}, classify), undefined)
    const missing = request([join(root, 'missing')])
    assert.equal(emxAvailability(missing, 1, helper, spawnSync, () => {}, classify), undefined)
  } finally { temp.remove() }
})
