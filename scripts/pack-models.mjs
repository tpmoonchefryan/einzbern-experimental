// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile, constants as fs } from 'node:fs/promises'
import { join } from 'node:path'
import { constants as z, createZstdCompress } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { files, header, pad, inspect, prefix, extract } from '../runtime/model-files.mjs'

process.umask(0o077)
const [input, out, mode, ...extra] = process.argv.slice(2)
assert(input && out && !extra.length && (!mode || mode === '--candidate'),
  'pack-models.mjs AUDITED_DIRECTORY OUTPUT [--candidate]')
const version = '1.0.0'
const release = '5.11.2-experimental.10'
// Ship the notices with every copy, including an offline archive by itself.
const source = name => name.startsWith('MODEL-') ?
  new URL('../distribution/models/' + name, import.meta.url) : join(input, name)
const entries = []
for (const name of files) entries.push({ name, ...await inspect(source(name)) })
async function * tar() {
  for (const file of entries) {
    yield header(file)
    yield * createReadStream(source(file.name))
    yield Buffer.alloc(pad(file.bytes))
  }
  yield Buffer.alloc(1024)
}
await mkdir(out, { recursive: true })
const file = prefix(version) + '.tar.zst'
const dest = join(out, file)
await pipeline(tar(), createZstdCompress({ params: {
  [z.ZSTD_c_compressionLevel]: 4, [z.ZSTD_c_windowLog]: 29,
  [z.ZSTD_c_enableLongDistanceMatching]: 1, [z.ZSTD_c_checksumFlag]: 1,
} }), createWriteStream(dest, { flags: 'wx' }))
const lock = { schemaVersion: 'einzbern.models.v1', version, release, file, ...await inspect(dest),
  expanded: entries.reduce((sum, item) => sum + item.bytes, 0), files: entries }
const manifest = JSON.stringify(lock, null, 2) + '\n'
if (!mode) assert.equal(manifest, await readFile(new URL('../runtime/models.json', import.meta.url), 'utf8'))
const scratch = await mkdtemp(join(out, '.check-'))
try { await extract(dest, scratch, lock) } finally { await rm(scratch, { recursive: true }) }
await writeFile(join(out, prefix(version) + '.manifest.json'), manifest, { flag: 'wx' })
await writeFile(join(out, prefix(version) + '.sha256'), lock.sha256 + '  ' + file + '\n', { flag: 'wx' })
for (const name of ['MODEL-CARD.md', 'MODEL-LICENSES.txt']) {
  await copyFile(new URL('../distribution/models/' + name, import.meta.url), join(out, name), fs.COPYFILE_EXCL)
}
console.log(JSON.stringify({ file, bytes: lock.bytes, expanded: lock.expanded, sha256: lock.sha256,
  pinned: !mode, roundTrip: true }))
