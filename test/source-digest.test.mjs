// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync,
  readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { inventory } from '../engine/identity.mjs'
import { darwinContentDigest } from '../engine/source-digest.mjs'

const hex = '1'.repeat(64)
const good = { status: 0, stdout: JSON.stringify({ schemaVersion: 'emx.source-digest.v1',
  ioPolicyResult: 0, sha256: hex }) }

test('restart hashing delegates every Darwin byte read to a bounded, isolated no-materialization child', t => {
  const temp = mkdtempDisposableSync('/tmp/emx-digest-')
  t.after(() => temp.remove())
  const path = join(realpathSync(temp.path), 'source')
  writeFileSync(path, 'never pass source bytes on stdin')
  const entry = lstatSync(path, { bigint: true })
  const proof = Object.assign(() => true, { key: hex })
  let calls = 0
  const digest = darwinContentDigest(new Map([[path, entry]]), proof, (binary, args, options) => {
    calls++
    assert.equal(binary, '/usr/bin/ruby')
    assert.deepEqual(args.slice(0, 3), ['--disable-gems', '--disable-rubyopt', '-e'])
    assert(args[3].indexOf('policy.call(3, 0, 1)') < args[3].indexOf('File.open('))
    assert(args[3].includes('File::RDONLY | File::NOFOLLOW | File::NONBLOCK'))
    assert.equal(options.cwd, '/')
    assert.deepEqual(options.env, { PATH: '/usr/bin:/bin', LC_ALL: 'C' })
    assert.equal(options.timeout, 10000)
    const request = JSON.parse(options.input)
    assert.equal(request.key, hex)
    assert.deepEqual(request.files[0].stamp, ['dev', 'ino', 'nlink', 'ctimeNs', 'mtimeNs',
      'birthtimeNs', 'size', 'mode', 'blocks'].map(key => String(entry[key])))
    assert.equal(request.files[0].path, path)
    assert(!options.input.includes('never pass source bytes'))
    return good
  })
  assert.equal(calls, 1)
  assert.equal(digest.toString('hex'), hex)
})

test('missing metadata, failed policy, malformed reply and changed proof cannot authorize restart reuse', () => {
  const proof = Object.assign(() => true, { key: hex })
  for (const response of [{ status: 1 }, { ...good, signal: 'SIGKILL' }, { ...good, error: Error('unavailable') },
    { ...good, stdout: '{' }, { ...good, stdout: 'null' },
    ...[{ ioPolicyResult: -1 }, { schemaVersion: 'other' }, { sha256: 'invalid' }].map(change =>
      ({ ...good, stdout: JSON.stringify({ ...JSON.parse(good.stdout), ...change }) }))])
    assert.throws(() => darwinContentDigest(new Map(), proof, () => response), /source_digest_unavailable/)
  assert.throws(() => darwinContentDigest(new Map(), Object.assign(() => false, { key: hex }), () => good),
    /snapshot_changed/)
})

test('on Darwin the no-materialization helper returns the original digest and refuses a replaced inode',
  { skip: process.platform !== 'darwin' }, t => {
    const temp = mkdtempDisposableSync('/tmp/emx-digest-')
    t.after(() => temp.remove())
    const base = realpathSync(temp.path)
    const root = join(base, 'library'), user = join(base, 'user'), device = join(base, 'device')
    for (const path of [root, user, device]) mkdirSync(path)
    const path = join(root, 'source')
    writeFileSync(path, 'isolated fixture')
    const proof = inventory(root, user, device)
    const expected = createHash('sha256').update(proof.key).update('isolated fixture').digest()
    assert.deepEqual(proof.contentDigest(), expected)
    const entries = new Map([[path, lstatSync(path, { bigint: true })]])
    renameSync(path, path + '.old')
    symlinkSync(path + '.old', path)
    assert.throws(() => darwinContentDigest(entries, proof), /snapshot_changed/)
    assert.equal(proof(), false)
  })

test('an injected native dataless attribute refuses the optional digest before any source data open',
  { skip: process.platform !== 'darwin' }, t => {
    const temp = mkdtempDisposableSync('/tmp/emx-digest-')
    t.after(() => temp.remove())
    const path = join(realpathSync(temp.path), 'source')
    writeFileSync(path, 'synthetic hydrated source')
    const entry = lstatSync(path, { bigint:true })
    const fields = ['dev','ino','nlink','ctimeNs','mtimeNs','birthtimeNs','size','mode','blocks']
    const input = JSON.stringify({ key:hex, files:[{ path, stamp:fields.map(key => String(entry[key])) }] })
    const source = readFileSync(new URL('../engine/source-digest.rb', import.meta.url), 'utf8')
    const inject = `
original_probe = probe.method(:call)
probe.define_singleton_method(:call) do |*args|
  result = original_probe.call(*args)
  raise 'native probe unavailable' unless result.zero?
  bytes = args[2]
  bits = bytes.byteslice(36, 4).unpack1('V') | 0x40000000
  bytes[36, 4] = [bits].pack('V')
  result
end
$data_opens = 0
class << File
  alias_method :ordinary_open, :open
  def open(*args, &block)
    $data_opens += 1
    ordinary_open(*args, &block)
  end
end
at_exit { STDERR.write("DATA_OPENS=#{$data_opens}\\n") }
`
    assert.equal(source.split("require 'digest'").length, 2)
    const script = source.replace("require 'digest'", "require 'digest'\n"+inject)
    const result = spawnSync('/usr/bin/ruby', ['--disable-gems','--disable-rubyopt','-e',script], {
      input, encoding:'utf8', cwd:'/', env:{ PATH:'/usr/bin:/bin', LC_ALL:'C' }, timeout:5000,
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'DATA_OPENS=0\n')
  })
