// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync, mkdirSync, readFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { download, installModels } from '../runtime/install-models.mjs'
import { header, pad, files, extract, validate, verifyTree } from '../runtime/model-files.mjs'
import { lock, manifestSha256, modelState, indexRevision } from '../runtime/model-state.mjs'
import { modelInputs, modelDigests, modelAssets, releaseAssets, subjectNames } from '../scripts/signing/statement.mjs'
import { CHANNEL_VERSION, parseArguments, verifyOfficial } from '../skill/mana-orchestrate/scripts/install.mjs'

function temp(t) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-model-'))
  t.after(() => dir.remove())
  return dir.path
}
const signature = bytes => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })

function fixture(change = () => {}) {
  const data = Buffer.from('fixture')
  const members = files.map(name => ({ name, ...signature(data) }))
  const tar = Buffer.concat([...members.flatMap(f => [header(f), data, Buffer.alloc(pad(f.bytes))]), Buffer.alloc(1024)])
  change(tar)
  const archive = zstdCompressSync(tar)
  return { archive, spec: { ...lock, ...signature(archive), files: members, expanded: files.length * data.length } }
}

test('model transfer defaults, explicit offline inputs and conflicting flags', () => {
  const parse = (...args) => parseArguments(['--version', CHANNEL_VERSION, ...args])
  assert.equal(parse().noModels, false)
  assert.equal(parse('--no-models').noModels, true)
  assert(parse('--model-archive', 'm.tar.zst', '--wheelhouse', 'wheels').modelArchive.endsWith('m.tar.zst'))
  for (const args of [['--no-models', '--model-archive', 'bad'], ['--no-models', '--no-models'],
    ['--wheelhouse', 'dir'], ['--model-archive'], ['--models-url', 'elsewhere']]) assert.throws(() => parse(...args))
  assert(parseArguments(['--archive', 'a.community.tar.gz', '--sha256', lock.sha256]).noModels)
})

test('the signed manifest binds one model digest, license and card to engine releases only', t => {
  const dir = temp(t)
  modelInputs(dir)
  const s = { version: CHANNEL_VERSION, ...modelDigests(dir) }
  assert.equal(s.modelManifestSha256, manifestSha256)
  assert.equal(s.modelSha256, lock.sha256)
  assert.equal(subjectNames(CHANNEL_VERSION).length, 8)
  const [engine, skill] = releaseAssets(s, 'checksum', 'receipt')
  assert(!Object.hasOwn(engine, lock.file))
  assert.equal(modelAssets({ ...s, version: lock.release })[lock.file], lock.sha256)
  assert(!Object.hasOwn(skill, lock.file))
  assert(!Object.hasOwn(modelAssets({ ...s, version: 'next' }), lock.file))
  assert.throws(() => modelAssets({ ...s, modelSha256: '0'.repeat(64) }))
  assert.throws(() => verifyOfficial(Buffer.from('{}'), 'model', s.modelSha256))
  writeFileSync(join(dir, 'MODEL-CARD.md'), 'other')
  assert.throws(() => modelDigests(dir))
  assert.notEqual(indexRevision('R'), indexRevision('W'))
})

test('exact ustar, path inventory, member hashes and a hard decompression limit', async t => {
  const dir = temp(t)
  const prepare = (name, sample) => {
    const f = join(dir, name + '.zst')
    writeFileSync(f, sample.archive)
    const output = join(dir, name)
    mkdirSync(output)
    return [f, output, sample.spec]
  }
  const ok = prepare('good', fixture())
  await extract(...ok)
  writeFileSync(join(ok[1], 'unexpected.py'), 'no')
  await assert.rejects(verifyTree(ok[1], ok[2]))
  for (const [name, change] of Object.entries({
    traverse: data => data.write('../file'), link: data => { data[156] = 50 },
    bytes: data => { data[512] ^= 1 }, tail: data => { data[data.length - 1] = 1 },
    size: data => data.write('77777777777', 124),
  })) await assert.rejects(extract(...prepare(name, fixture(change))))
  const bad = prepare('digest', fixture())
  bad[2].sha256 = '0'.repeat(64)
  await assert.rejects(extract(...bad))
  assert.throws(() => validate({ ...lock, files: [...lock.files, lock.files[0]] }))
  assert.throws(() => validate({ ...lock, release: '../main' }))
})

test('range resume, ignored ranges, interruption, malformed response and checksum failure', async t => {
  const part = join(temp(t), 'download.part')
  const data = Buffer.from('12345678')
  const expected = signature(data)
  await assert.rejects(download(part, expected, () => new Response('123')))
  assert.equal(readFileSync(part, 'utf8'), '123')
  await assert.rejects(download(part, expected, () => new Response('45678', { status: 206 })))
  await download(part, expected, ({ headers }) => {
    assert.equal(headers.range, 'bytes=3-')
    return new Response('45678', { status: 206, headers: { 'content-range': 'bytes 3-7/8' } })
  })
  assert.deepEqual(readFileSync(part), data)
  writeFileSync(part, 'xx')
  await download(part, expected, () => new Response(data))
  assert.deepEqual(readFileSync(part), data)
  writeFileSync(part, '')
  await assert.rejects(download(part, expected, () => new Response('123456789')))
  await assert.rejects(download(part, expected, () => new Response('XXXXXXXX')))
  assert(!existsSync(part))
})

test('invalid proof, offline missing file, lock conflicts and redirected cache cannot activate', async t => {
  const home = temp(t)
  const signed = { modelSha256: lock.sha256, modelManifestSha256: manifestSha256 }
  const state = modelState(home)
  assert(state.run.startsWith(home))
  await assert.rejects(installModels({ home, signed: { ...signed, modelSha256: '' } }))
  await assert.rejects(installModels({ home, signed, offline: true }))
  const lease = new DatabaseSync(join(state.root, 'models/.install.sqlite'))
  lease.exec('BEGIN IMMEDIATE')
  try {
    await assert.rejects(installModels({ home, signed, offline: true }), /locked/)
  } finally { lease.close() }
  assert(!existsSync(state.run))
  const redirected = temp(t)
  symlinkSync(home, join(redirected, 'emx'), 'dir')
  await assert.rejects(installModels({ home: redirected, signed, offline: true }))
  assert(!existsSync(join(home, "models")))
})
