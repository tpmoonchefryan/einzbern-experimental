// SPDX-License-Identifier: Apache-2.0
// Small APFS-only cost check for the optional restart digest, using hydrated
// synthetic bytes. It is not a W end-to-end benchmark or a tail estimate.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inventory } from '../engine/identity.mjs'

assert.equal(process.platform, 'darwin')
const temp = mkdtempDisposableSync('/tmp/emx-digest-')
try {
  const root = realpathSync(temp.path)
  assert.equal(statfsSync(root).type, 0x1a)
  const library = join(root,'library'), user = join(root,'user'), device = join(root,'device')
  for (const path of [library,user,device]) mkdirSync(path)
  const paths = Array.from({length:16}, (_,i) => join(library,String(i).padStart(2,'0')))
  const data = Buffer.alloc(1024 * 1024, 65)
  for (const path of paths) writeFileSync(path,data)
  const proof = inventory(library,user,device)
  const plain = () => {
    const digest = createHash('sha256').update(proof.key)
    for (const path of paths) digest.update(readFileSync(path))
    assert(proof())
    return digest.digest()
  }
  const rows = []
  for (let round=0; round<4; round++) {
    const elapsed = {}, outputs = {}
    const order = round % 2 ? ['guarded','plain'] : ['plain','guarded']
    for (const method of order) {
      const start = performance.now()
      outputs[method] = method === 'plain' ? plain() : proof.contentDigest()
      elapsed[method] = performance.now() - start
    }
    assert.deepEqual(outputs.guarded,outputs.plain)
    rows.push({round,order,...elapsed,deltaMs:elapsed.guarded-elapsed.plain})
  }
  console.log(JSON.stringify({ schemaVersion:'emx.storage-digest-cost.v1', platform:process.platform,
    node:process.version, bytes:proof.bytes, files:paths.length, rows,
    conclusion:'The guard is retained for no-materialization safety; these four local pairs establish no W latency benefit.' },null,2))
} finally { temp.remove() }
