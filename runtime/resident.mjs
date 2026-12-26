import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { local, runId, verifyFiles } from './antigravity.mjs'
import { modelInput, ReplayError, requireValue, validatePrediction } from './contract.mjs'

const worker = fileURLToPath(new URL('./worker.py', import.meta.url))
const names = {
  r1: 'R__prod_v1_r_lora_B', r2: 'R__prod_v2_r_lora_B_soup3_wise07',
  w1: 'W__prod_v1_dual_dora_C_kl', timing: 'T__prod_v1_events_mlp_znorm',
  frozen: 'frozen_e5_small_doc_encoder',
}
const frozen = 'onnx_exports/' + names.frozen

export function dependencies(profile) {
  const files = ['src/infer_dplus_hybrid_onnx.py']
  if (profile === 'timing') {
    const dir = 'bundles/T/prod_v1_events_mlp_znorm/'
    return files.concat(dir + 'bundle_config.json', dir + 'events_mlp_numpy.npz')
  }
  const dir = 'onnx_exports/' + names[profile] + '/'
  files.push(dir + 'tokenizer/tokenizer.json')
  if (profile !== 'w1') files.push(frozen + '/encoder_emb_fp16.onnx')
  if (profile !== 'frozen') {
    files.push(dir + 'task_heads_numpy.npz', dir + 'onnx_bundle_config.json',
      dir + (profile === 'r2' ? 'encoder_hybrid_fp16_int8.onnx' : 'encoder_emb_fp16.onnx'))
  }
  return files
}

export function chooseProfile(slot, mode, version) {
  if (slot === 'T') return 'timing'
  if (mode === 'frozen') return 'frozen'
  if (slot === 'W') return 'w1'
  requireValue(slot === 'R' && [undefined, 'r1', 'r2'].includes(version), 'invalid_profile')
  return version ?? (mode === 'hybrid' ? 'r2' : 'r1')
}

// Single-flight pipe. A timeout invalidates that process, never a later request's response.
export class Resident {
  #child
  #pending
  #verified = new Set()
  #tail = Promise.resolve()
  #closed = false
  #prepared

  constructor(run, { cache = ':memory:', timeoutMs = 60000 } = {}) {
    this.run = run && resolve(run)
    this.cache = cache
    this.timeoutMs = timeoutMs
  }

  model(slot, mode, { scope = 'fixture', version } = {}) {
    const profile = chooseProfile(slot, mode, version)
    requireValue(['lora', 'hybrid', 'frozen'].includes(mode), 'invalid_model_mode')
    const bundle = runId + '_' + names[profile].replace('__', '_') + '__' + (slot === 'T' ? 'events' : mode)
    return {
      bundle_id: bundle, mode: slot === 'T' ? 'events' : mode, profile,
      infer: request => {
        requireValue(request.slot === slot, 'request_mismatch')
        const clean = modelInput(request)
        const call = () => this.#send({ id: randomUUID(), request: clean, revision: runId, profile,
          bundle, mode, scope })
        const result = this.#tail.then(call)
        this.#tail = result.catch(() => {})
        return result.then(value => validatePrediction(clean, value, bundle))
      },
    }
  }

  // Private, immutable pool from a verified engine generation. Callers on the
  // public socket cannot submit candidate records, identifiers or a generation.
  projected(slot, scope, candidates, query, at, traceId, skip = []) {
    const model = this.model(slot, 'lora', { scope })
    const call = async () => {
      const old = this.#prepared
      const hit = old?.candidates === candidates && old.scope === scope && old.slot === slot
      const generation = hit ? old.generation : randomUUID()
      const row = { slot, trace_id: traceId, input_text: query, as_of: at }
      const request = hit ? row : modelInput({ ...row, candidates })
      const result = await this.#send({ id: randomUUID(), revision: runId, profile: model.profile,
        bundle: model.bundle_id, request, scope, mode: 'lora', generation, skip })
      this.#prepared = { slot, scope, candidates, generation }
      const omit = new Set(skip)
      const pool = skip.length ? candidates.filter(c => !omit.has(c.ref)) : candidates
      if (pool.length) {
        requireValue(result.order?.length === pool.length && result.scores?.length === pool.length,
          'incomplete_ranking')
        result.ranked = result.order.map(i => {
          requireValue(Number.isSafeInteger(i) && pool[i], 'unknown_ref_or_revision')
          return { ref: pool[i].ref, revision: pool[i].revision, score: result.scores[i] }
        })
        delete result.order
        delete result.scores
      }
      return validatePrediction({ ...row, candidates: pool }, result, model.bundle_id)
    }
    const result = this.#tail.then(call)
    this.#tail = result.catch(() => { this.#prepared = undefined })
    return result
  }

  async #send(message) {
    requireValue(!this.#closed, 'runtime_closed')
    requireValue(this.run, 'missing_run')
    try {
      if (!this.#verified.has(message.profile)) {
        await verifyFiles(this.run, dependencies(message.profile))
        this.#verified.add(message.profile)
      }
      requireValue(!this.#closed, 'runtime_closed')
      if (!this.#child) this.#start()
    } catch (error) {
      if (error instanceof ReplayError) throw error
      throw new ReplayError('runtime_io_error')
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#stop('inference_timeout'), this.timeoutMs)
      this.#pending = { id: message.id, resolve, reject, timer }
      this.#child.stdin.write(JSON.stringify(message) + '\n')
    })
  }

  #start() {
    mkdirSync(local, { recursive: true, mode: 0o700 })
    const child = spawn(join(local, 'cpu/bin/python'), ['-I', '-B', '-u', worker, this.cache], {
      cwd: this.run, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: local, HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false' },
    })
    this.#child = child
    const exited = () => {
      if (this.#child === child) this.#stop('runtime_unavailable')
    }
    child.on('error', exited)
    child.once('exit', exited)
    child.stdin.on('error', exited)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (child !== this.#child) return
      const pending = this.#pending
      let reply
      try {
        reply = JSON.parse(line)
      } catch {
        this.#stop('invalid_response')
        return
      }
      if (!pending || pending.id !== reply?.id) return this.#stop('request_mismatch')
      clearTimeout(pending.timer)
      this.#pending = undefined
      if (reply.error) pending.reject(new ReplayError(reply.error))
      else pending.resolve(reply.result)
    })
  }

  #stop(code) {
    this.#prepared = undefined
    const child = this.#child
    this.#child = undefined
    this.#verified.clear()
    if (this.#pending) {
      clearTimeout(this.#pending.timer)
      this.#pending.reject(new ReplayError(code))
      this.#pending = undefined
    }
    child?.kill('SIGKILL')
  }

  close() {
    this.#closed = true
    this.#stop('runtime_closed')
  }
}
