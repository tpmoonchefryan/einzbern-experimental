// SPDX-License-Identifier: Apache-2.0
// Offline. Exercise the real transfer client against a local stream. This does
// not generate a Sigstore proof or claim that the public download exists.
import assert from 'node:assert/strict'
import { createReadStream, existsSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fixtures } from '../runtime/antigravity.mjs'
import { installModels } from '../runtime/install-models.mjs'
import { lock, modelState, manifestSha256 } from '../runtime/model-state.mjs'
import { Resident } from '../runtime/resident.mjs'

const dir = resolve(process.argv[2])
assert(process.env.EMX_RUN)
const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-model-replay-'))
const home = temp.path
const state = modelState(home)
const original = new Resident(process.env.EMX_RUN)
const packaged = new Resident(state.run, { python: state.python })
const actual = globalThis.fetch
const base = 'https://github.com/tpmoonchefryan/einzbern-experimental/releases/download/v' + lock.release + '/'
const requests = []
try {
  globalThis.fetch = async (url, options) => {
    assert(url.startsWith(base))
    const name = url.slice(base.length)
    requests.push(name)
    if (name === 'emx-models-v' + lock.version + '.manifest.json') return new Response(readFileSync(join(dir, name)))
    assert.equal(name, lock.file)
    assert.equal(options.headers['accept-encoding'], 'identity')
    return new Response(createReadStream(join(dir, name)), { headers: { 'content-length': String(lock.bytes) } })
  }
  const proof = { modelManifestSha256: manifestSha256, modelSha256: lock.sha256 }
  // Prime only the pinned CPU environment using the maintainer's offline wheel cache.
  process.env.UV_OFFLINE = '1'
  const first = await installModels({ home, signed: proof })
  assert.equal(first.source, 'release')
  globalThis.fetch = () => { throw Error('unexpected network access') }
  const repeat = await installModels({ home, signed: proof })
  assert.equal(repeat.source, 'cache')
  assert.equal(requests.length, 2)
  const parity = {}
  for (const slot of ['R', 'W', 'T']) {
    const rows = await fixtures(process.env.EMX_RUN, slot)
    assert(rows.length > 0)
    for (const row of rows) {
      const result = await packaged.model(slot, 'lora').infer(row)
      const baseline = await original.model(slot, 'lora').infer(row)
      for (const key of ['ranked', 'abstain', 'action', 'abstain_probability', 'threshold']) {
        assert.deepEqual(result[key], baseline[key])
      }
      for (const hit of result.ranked) assert.deepEqual(Object.keys(hit).sort(), ['ref', 'revision', 'score'])
    }
    parity[slot] = rows.length
  }
  // A synthetic marker in text must not become a returned field or a persisted input.
  const marker = 'synthetic_private_marker_9051'
  for (const slot of ['R', 'W']) {
    const row = { trace_id: 'privacy', input_text: marker, as_of: '2026-01-01T00:00:00Z', slot,
      candidates: [{ ref: 'example', revision: 'v1', status: 'valid', text: marker }] }
    const reply = await packaged.model(slot, 'lora').infer(row)
    assert(!JSON.stringify(reply).includes(marker))
  }
  for (const name of ['index.sqlite', 'events.sqlite', 'telemetry.json']) assert(!existsSync(join(state.root, name)))
  console.log(JSON.stringify({ ok: true, version: lock.version, transport: 'offline-stream', probes: first.probes,
    verifiedCache: true, parity, returnedSyntheticMarker: false, modelBytes: lock.bytes, publication: false }))
} finally {
  globalThis.fetch = actual
  original.close()
  packaged.close()
  temp.remove()
}
