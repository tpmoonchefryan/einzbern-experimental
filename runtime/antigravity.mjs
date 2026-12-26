import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { modelInput, parseLines, ReplayError, requireValue, validatePrediction } from './contract.mjs'

export const local = existsSync(new URL('../release.json', import.meta.url)) ?
  join(homedir(), '.local/share/emx') : fileURLToPath(new URL('../.local/', import.meta.url))
const checksum = '736e475515ea9d792776c142a4879c0cf44b9017ea846f66dd3a64045ac6a8d5'
const script = 'src/infer_dplus_hybrid_onnx.py'
const frozen = 'onnx_exports/frozen_e5_small_doc_encoder'
export const runId = '20261223T222914Z'
const profiles = {
  R: { name: 'prod_v2_r_lora_B_soup3_wise07', args: ['--disable-abstain', '--conformal-alpha', '0.10', '--use-hybrid-int8'] },
  W: { name: 'prod_v1_dual_dora_C_kl', args: [] },
  T: { name: 'prod_v1_events_mlp_znorm', args: [] },
}

export function bundleId(slot) {
  return runId + '_' + slot + '_' + profiles[slot].name + (slot === 'T' ? '' : '__Dplus_hybrid')
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// The runner is executable code. Pin its reviewed manifest and check the dependencies we actually load.
export async function verifyFiles(root, paths) {
  const source = readFileSync(join(root, 'SHA256SUMS'))
  requireValue(createHash('sha256').update(source).digest('hex') === checksum, 'unverified_run')
  const manifest = new Map(source.toString('utf8').trimEnd().split('\n').map(line => [line.slice(66), line.slice(0, 64)]))
  for (const path of paths) {
    requireValue(manifest.has(path) && await digest(join(root, path)) === manifest.get(path), 'artifact_mismatch')
  }
}

export async function fixtures(root, slot) {
  requireValue(Object.hasOwn(profiles, slot), 'invalid_slot')
  const file = 'fixtures/' + slot.toLowerCase() + '_fixtures.jsonl'
  await verifyFiles(root, [file])
  return parseLines(readFileSync(join(root, file), 'utf8'))
}

function checkBatch(rows, slot) {
  requireValue(rows.length && rows.every(row => row.slot === slot), 'mixed_slots')
  requireValue(new Set(rows.map(row => row.trace_id)).size === rows.length, 'duplicate_request')
  const documents = new Map()
  for (const { candidates } of rows) {
    for (const { ref, revision, text } of candidates) {
      // The original runner caches embeddings across rows by this pair.
      const key = JSON.stringify([ref, revision])
      requireValue(!documents.has(key) || documents.get(key) === text, 'revision_conflict')
      documents.set(key, text)
    }
  }
}

export async function predict(root, requests, { int8W = false, timeoutMs = 60000 } = {}) {
  requireValue(root, 'missing_run')
  const rows = requests.map(modelInput)
  const slot = rows[0]?.slot
  checkBatch(rows, slot)
  const { name, args } = profiles[slot]
  const directory = slot === 'T' ? 'bundles/T/' + name : 'onnx_exports/' + slot + '__' + name
  const mode = slot === 'T' ? 'events_mlp' : 'hybrid'
  const files = [script]
  const options = ['--mode', mode, '--slot', slot, '--onnx-bundle-dir', directory, ...args]
  if (slot === 'T') {
    files.push(directory + '/bundle_config.json', directory + '/events_mlp_numpy.npz')
  } else {
    if (slot === 'W' && int8W) options.push('--use-hybrid-int8')
    const encoder = options.includes('--use-hybrid-int8') ? 'encoder_hybrid_fp16_int8.onnx' : 'encoder_emb_fp16.onnx'
    files.push(frozen + '/encoder_emb_fp16.onnx', directory + '/onnx_bundle_config.json',
      directory + '/tokenizer/tokenizer.json', directory + '/task_heads_numpy.npz', directory + '/' + encoder)
    // Never delegate final byte accounting to the model runner.
    options.push('--frozen-doc-onnx-dir', frozen)
  }

  try {
    await verifyFiles(root, files)
    mkdirSync(local, { recursive: true, mode: 0o700 })
    const scratch = mkdtempDisposableSync(join(local, 'cpu-'))
    try {
      const input = join(scratch.path, 'input.jsonl')
      const output = join(scratch.path, 'predictions.jsonl')
      writeFileSync(input, rows.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 })
      const runner = spawnSync(join(local, 'cpu/bin/python'), [
        '-I', '-B', script, ...options, '--input', input, '--output', output,
      ], {
        cwd: resolve(root), timeout: timeoutMs, killSignal: 'SIGKILL',
        env: { HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false', HOME: scratch.path },
      })
      requireValue(runner.error?.code !== 'ETIMEDOUT', 'inference_timeout')
      requireValue(!runner.error, 'runtime_unavailable')
      requireValue(runner.status === 0, 'inference_failed')
      const results = parseLines(readFileSync(output, 'utf8'))
      const byId = new Map(results.map(result => [result?.trace_id, result]))
      requireValue(results.length === rows.length && byId.size === rows.length, 'output_count_mismatch')
      return rows.map(row => validatePrediction(row, byId.get(row.trace_id), bundleId(slot)))
    } finally {
      scratch.remove()
    }
  } catch (error) {
    if (error instanceof ReplayError) throw error
    if (error.code) throw new ReplayError('runtime_io_error')
    throw error
  }
}
