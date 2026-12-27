// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { requireValue } from '../runtime/contract.mjs'

const script = readFileSync(new URL('./source-digest.rb', import.meta.url), 'utf8')
const fields = ['dev', 'ino', 'nlink', 'ctimeNs', 'mtimeNs', 'birthtimeNs', 'size', 'mode', 'blocks']

// A read in the Node process could hydrate an APFS placeholder, even if its
// metadata was available at inventory time. Only the child with its own
// verified no-materialization policy reads source bytes on Darwin.
export function darwinContentDigest(paths, proof, run = spawnSync) {
  requireValue(proof(), 'snapshot_changed')
  const files = [...paths].filter(([, entry]) => entry?.isFile()).map(([path, entry]) =>
    ({ path, stamp: fields.map(key => String(entry[key])) }))
  const input = JSON.stringify({ key: proof.key, files })
  requireValue(files.length <= 50000 && Buffer.byteLength(input) <= 2097152, 'source_digest_unavailable')
  const result = run('/usr/bin/ruby', ['--disable-gems', '--disable-rubyopt', '-e', script], {
    input, encoding: 'utf8', stdio: 'pipe', cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout: 10000, maxBuffer: 4096,
  })
  requireValue(proof(), 'snapshot_changed')
  requireValue(result.status === 0 && !result.signal && !result.error, 'source_digest_unavailable')
  let reply
  try { reply = JSON.parse(result.stdout) } catch { /* an invalid helper cannot authorize reuse */ }
  requireValue(reply?.schemaVersion === 'emx.source-digest.v1' && reply.ioPolicyResult === 0 &&
    typeof reply.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(reply.sha256), 'source_digest_unavailable')
  return Buffer.from(reply.sha256, 'hex')
}
