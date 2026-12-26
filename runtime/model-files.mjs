// SPDX-License-Identifier: Apache-2.0
// The engine pins this exact data-only format. Never interpret a path from a tar entry.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { constants, createZstdDecompress } from 'node:zlib'
import { pipeline } from 'node:stream/promises'

export const files = ['frozen.onnx', 'r.onnx', 'w.onnx', 'tokenizer.json', 'r.npz', 'w.npz', 't.npz', 'config.json',
  'MODEL-LICENSES.txt', 'MODEL-CARD.md']
const digest = /^[a-f0-9]{64}$/u
export const prefix = version => 'emx-models-v' + version
export function validate(lock) {
  assert.equal(lock.schemaVersion, 'einzbern.models.v1')
  assert.match(lock.version, /^\d+\.\d+\.\d+$/u)
  assert.match(lock.release, /^\d+\.\d+\.\d+-experimental\.\d+$/u)
  assert.equal(lock.file, prefix(lock.version) + '.tar.zst')
  assert(Number.isSafeInteger(lock.bytes) && lock.bytes > 0 && lock.bytes < 2 ** 31)
  assert.match(lock.sha256, digest)
  assert.deepEqual(lock.files.map(f => f.name), files)
  let total = 0
  for (const f of lock.files) {
    assert.match(f.sha256, digest)
    assert(Number.isSafeInteger(f.bytes) && f.bytes > 0)
    total += f.bytes
  }
  assert(total === lock.expanded && total < 2 ** 31)
  return lock
}

export async function inspect(path) {
  const stat = await lstat(path)
  assert(stat.isFile(), 'unexpected model file type')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return { bytes: stat.size, sha256: hash.digest('hex') }
}

export async function verifyFile(path, expected) {
  assert.deepEqual(await inspect(path), { bytes: expected.bytes, sha256: expected.sha256 }, 'model digest mismatch')
}

export async function verifyTree(dir, lock) {
  validate(lock)
  assert((await lstat(dir)).isDirectory())
  assert.deepEqual((await readdir(dir)).sort(), [...files].sort(), 'unexpected model files')
  for (const file of lock.files) await verifyFile(join(dir, file.name), file)
}

export function header({ name, bytes }) {
  assert(files.includes(name))
  const block = Buffer.alloc(512)
  block.write(name)
  const octal = (n, offset, size) => block.write(n.toString(8).padStart(size - 1, '0'), offset)
  octal(0o600, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(bytes, 124, 12)
  octal(0, 136, 12)
  block.fill(32, 148, 156)
  block.write('0', 156)
  block.write('ustar', 257)
  block.write('00', 263)
  octal(block.reduce((sum, x) => sum + x, 0), 148, 7)
  block[154] = 0
  return block
}

export const pad = bytes => (512 - bytes % 512) % 512

async function unpack(stream, dest, lock) {
  const iter = stream[Symbol.asyncIterator]()
  let rest = Buffer.alloc(0)
  async function consume(size, sink) {
    while (size > 0) {
      if (!rest.length) {
        const next = await iter.next()
        assert(!next.done, 'truncated model payload')
        rest = next.value
      }
      const chunk = rest.subarray(0, size)
      await sink(chunk)
      rest = rest.subarray(chunk.length)
      size -= chunk.length
    }
  }
  async function expect(bytes) {
    let pos = 0
    await consume(bytes.length, chunk => {
      assert(chunk.equals(bytes.subarray(pos, pos + chunk.length)), 'noncanonical model archive')
      pos += chunk.length
    })
  }
  for (const entry of lock.files) {
    await expect(header(entry))
    const fd = await open(join(dest, entry.name), 'wx', 0o600)
    const hash = createHash('sha256')
    try {
      await consume(entry.bytes, async chunk => {
        hash.update(chunk)
        await fd.writeFile(chunk)
      })
      assert.equal(hash.digest('hex'), entry.sha256, 'bad model member')
    } finally { await fd.close() }
    await expect(Buffer.alloc(pad(entry.bytes)))
  }
  await expect(Buffer.alloc(1024))
  assert(rest.length === 0 && (await iter.next()).done, 'trailing model data')
}

export async function extract(path, dest, lock) {
  validate(lock)
  await verifyFile(path, lock)
  assert((await lstat(dest)).isDirectory() && (await readdir(dest)).length === 0)
  const decoder = createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 29 }, chunkSize: 256 * 1024 })
  await pipeline(createReadStream(path), decoder, stream => unpack(stream, dest, lock))
  await verifyTree(dest, lock)
}
