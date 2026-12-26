// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { readUstar, writeUstar } from '../.baselines/einzbern/scripts/lib/tar.mjs'
import { CHANNEL_VERSION } from '../skill/mana-orchestrate-experimental/scripts/install.mjs'

const root = resolve(import.meta.dirname, '..')
const { version, name, engines } = JSON.parse(readFileSync(join(root, 'package.json')))
assert.equal(name, 'einzbern-experimental')
assert.equal(version, CHANNEL_VERSION)
assert.equal(process.versions.node, engines.node)
const sha = data => createHash('sha256').update(data).digest('hex')

// Keep each relative filename in the name field, with the common, versioned
// top-level directory in POSIX ustar's prefix field. Preserve upstream modes.
function archive(top, files) {
  assert(Buffer.byteLength(top) <= 155)
  const bytes = writeUstar(files)
  for (let p = 0; p < bytes.length - 1024;) {
    const header = bytes.subarray(p, p + 512)
    const size = parseInt(header.toString('ascii', 124, 135), 8)
    assert(Number.isSafeInteger(size) && size >= 0)
    assert(header.subarray(345, 500).every(x => x === 0))
    header.write(top, 345, 155)
    header.fill(32, 148, 156)
    const sum = header.reduce((n, x) => n + x, 0)
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
    p += 512 * (1 + Math.ceil(size / 512))
  }
  const wanted = new Map(files.map(f => [top + '/' + f.path, sha(f.bytes)]))
  for (const entry of readUstar(bytes)) {
    assert.equal(wanted.get(entry.path), sha(entry.bytes))
    wanted.delete(entry.path)
  }
  assert.equal(wanted.size, 0)
  // Match the upstream writer's RFC 1952 header on Darwin and Linux.
  const compressed = gzipSync(bytes, { level: 9 })
  assert.equal(compressed.readUInt16BE(0), 0x1f8b)
  compressed.fill(0, 4, 8)
  compressed[9] = 0xff
  return compressed
}

export function pack(out) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'emx-package-'))
  try {
    const tree = join(scratch.path, 'root')
    const value = JSON.parse(execFileSync(process.execPath,
      ['scripts/package.mjs', version, '--portable', tree], { cwd: root, maxBuffer: 4194304, timeout: 180000 }))
    assert.equal(value.version, version)
    assert.equal(value.dest, tree)
    const files = value.entries.map(entry => {
      const bytes = readFileSync(join(tree, entry.path))
      assert.equal(sha(bytes), entry.sha256, entry.path)
      return { path: entry.path, bytes }
    })
    const manifest = { schemaVersion: 'einzbern.release-manifest.v1', version, nodeFloor: '24.0.0',
      installTreeDigest: value.sha256, files: value.entries }
    files.push({ path: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') })
    const top = name + '-' + version
    const bytes = archive(top, files)
    const sha256 = sha(bytes)
    const file = top + '.tar.gz'
    mkdirSync(out, { recursive: true, mode: 0o700 })
    writeFileSync(join(out, file), bytes, { flag: 'wx' })
    writeFileSync(join(out, file + '.sha256'), sha256 + '  ' + file + '\n', { flag: 'wx' })
    return { ok: true, reasonCode: 'RELEASE_PACKED', version, file, sha256, files: value.files,
      bytes: bytes.length, installTreeDigest: value.sha256 }
  } finally {
    scratch.remove()
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  assert(!args.length || args.length === 2 && args[0] === '--out', 'usage: pack-release.mjs [--out DIR]')
  console.log(JSON.stringify(pack(resolve(args[1] || 'dist/release'))))
}
