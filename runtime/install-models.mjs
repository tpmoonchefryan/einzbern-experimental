// SPDX-License-Identifier: Apache-2.0
// Loaded from the verified, freshly unpacked engine, never from a downloaded model.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { constants, existsSync, lstatSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { extract, prefix, verifyFile, verifyTree } from './model-files.mjs'
import { manifest, manifestSha256, lock, modelState, requirements } from './model-state.mjs'
import { Resident } from './resident.mjs'

const base = 'https://github.com/tpmoonchefryan/einzbern-experimental/releases/download/v'
const root = base + lock.release + '/'
const signal = () => AbortSignal.timeout(900000)

async function checkManifest() {
  const response = await fetch(root + prefix(lock.version) + '.manifest.json', { signal: signal() })
  assert(response.status === 200, 'model manifest unavailable')
  let n = 0
  for await (const chunk of response.body) {
    assert(manifest.subarray(n, n + chunk.length).equals(chunk), 'model manifest mismatch')
    n += chunk.length
  }
  assert(n === manifest.length, 'short model manifest')
}

// Validate any resume range against the signed size. Partial bytes cannot become a model.
export async function download(path, expected, request) {
  const fd = await open(path, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const stat = await fd.stat()
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= expected.bytes, 'invalid partial model')
    let offset = stat.size
    if (offset < expected.bytes) {
      const headers = { 'accept-encoding': 'identity' }
      if (offset) headers.range = 'bytes=' + offset + '-'
      const response = await request({ headers, signal: signal() })
      if (response.status === 206) {
        assert.equal(response.headers.get('content-range'),
          'bytes ' + offset + '-' + (expected.bytes - 1) + '/' + expected.bytes, 'bad model range')
      } else {
        assert.equal(response.status, 200, 'model download failed')
        await fd.truncate(0)
        offset = 0
      }
      const length = response.headers.get('content-length')
      if (length !== null) assert.equal(Number(length), expected.bytes - offset, 'bad model length')
      for await (const chunk of response.body) {
        assert(offset + chunk.length <= expected.bytes, 'oversized model')
        let pos = 0
        while (pos < chunk.length) {
          const { bytesWritten } = await fd.write(chunk, pos, chunk.length - pos, offset)
          assert(bytesWritten > 0)
          pos += bytesWritten
          offset += bytesWritten
        }
      }
      assert.equal(offset, expected.bytes, 'interrupted model download')
    }
  } finally { await fd.close() }
  try { await verifyFile(path, expected) } catch (error) {
    await unlink(path)
    throw error
  }
}

function uv(args, offline) {
  const run = spawnSync('uv', ['--no-config', ...(offline ? ['--offline'] : []), ...args], {
    encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (run.status !== 0) throw new Error('CPU environment failed at uv ' + args[0] +
    (run.error?.code === 'ENOENT' ? ' (install uv first)' : offline ?
      ' (offline mode needs Python 3.11 and cached or local locked wheels)' : ' (check Python 3.11 and locked wheels)'))
  return run.stdout
}

async function environment(state, offline, wheels) {
  if (existsSync(state.env)) {
    assert((await lstat(state.env)).isDirectory() && existsSync(state.python), 'invalid CPU environment')
    return
  }
  const stage = await mkdtemp(join(state.root, '.python-'))
  try {
    uv(['venv', '--python', '3.11', '--relocatable', stage], offline)
    const python = join(stage, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    uv(['pip', 'install', '--python', python, '--only-binary', ':all:', '--require-hashes',
      ...(wheels ? ['--no-index', '--find-links', wheels] : []), '-r', requirements], offline)
    uv(['pip', 'check', '--python', python], true)
    await rename(stage, state.env)
  } finally { await rm(stage, { recursive: true, force: true }) }
}

export async function smoke(run, python, selected = lock) {
  const runtime = new Resident(run, { python, selected })
  try {
    const slots = []
    for (const slot of ['R', 'W', 'T']) {
      const candidate = { ref: 'candidate', revision: 'v1', text: '本地索引检查 index check', status: 'valid' }
      const request = { slot, trace_id: 'self-test', input_text: '索引', as_of: '2026-01-01T00:00:00Z',
        candidates: slot === 'T' ? [] : [candidate], event_features: { host: 'probe', turn_idx: 1,
          turns_since_last_recall: 0, prev_tool_error: false, error_streak: 0, already_shown_count: 0,
          has_recall_output: false, new_min_ids_in_output: 0 } }
      const result = await runtime.model(slot, 'lora').infer(request)
      if (slot !== 'T') assert.equal(result.ranked[0]?.ref, candidate.ref)
      assert.equal(result.ranked.length, request.candidates.length)
      slots.push(slot)
    }
    return slots
  } finally { runtime.close() }
}

export async function installModels({ home, archive, offline, wheels, signed }) {
  if (signed) {
    assert.equal(signed.modelManifestSha256, manifestSha256, 'signed model manifest mismatch')
    assert.equal(signed.modelSha256, lock.sha256, 'signed model digest mismatch')
  } else {
    assert(offline && archive, 'local model requires explicitly verified engine')
  }
  const state = modelState(home)
  const store = join(state.root, 'models')
  for (const path of [state.root, store]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    assert((await lstat(path)).isDirectory(), 'unsafe model location')
  }
  // SQLite releases the writer lock on process exit, including a hard interruption.
  const lease = join(store, '.install.sqlite')
  const marker = lstatSync(lease, { throwIfNoEntry: false })
  if (marker) assert(marker.isFile() && marker.nlink === 1, 'unsafe installer lock')
  const db = new DatabaseSync(lease)
  try {
    db.exec('BEGIN IMMEDIATE')
    const result = { version: lock.version, sha256: lock.sha256, expanded: lock.expanded }
    if (existsSync(state.run)) {
      await verifyTree(state.run, lock)
      await environment(state, offline, wheels)
      return { ...result, source: 'cache', probes: await smoke(state.run, state.python) }
    }
    const partial = join(store, lock.sha256 + '.part')
    if (!archive) {
      assert(!offline && signed, 'offline model archive missing')
      await checkManifest()
      await download(partial, lock, opts => fetch(root + lock.file, opts))
    }
    const stage = await mkdtemp(join(store, '.unpacking-'))
    try {
      await extract(archive || partial, stage, lock)
      await environment(state, offline, wheels)
      const probes = await smoke(stage, state.python)
      await rename(stage, state.run)
      if (!archive) await unlink(partial)
      return { ...result, source: archive ? 'local' : 'release', probes }
    } finally { await rm(stage, { recursive: true, force: true }) }
  } finally { db.close() }
}
