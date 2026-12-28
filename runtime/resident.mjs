import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { local, runId, verifyFiles } from './antigravity.mjs'
import { indexRevision, lock } from './model-state.mjs'
import { indexStage, indexCause } from './index-evidence.mjs'
import { verifyTree } from './model-files.mjs'
import { defaultReadPolicy, projectedMode, modelInput, ReplayError, requireValue,
  validateComparison, validatePrediction } from './contract.mjs'

const worker = fileURLToPath(new URL('./worker.py', import.meta.url))
const names = {
  r1: 'R__prod_v1_r_lora_B', r2: 'R__prod_v2_r_lora_B_soup3_wise07',
  w1: 'W__prod_v1_dual_dora_C_kl', timing: 'T__prod_v1_events_mlp_znorm',
  frozen: 'frozen_e5_small_doc_encoder',
}
const frozen = 'onnx_exports/' + names.frozen

export function dependencies(profile) {
  const files = []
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
  if (mode === 'frozen' || mode === 'fusion') return 'frozen'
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
  // Two recent immutable pools per profile allow alternating role views.
  // Keep neither the query nor the previous prediction.
  #prepared = new Map()
  #readPolicy
  #adviceOnly

  get readPolicy() { return this.#readPolicy }
  get running() { return Boolean(this.#child && this.#child.exitCode === null && !this.#child.killed) }

  constructor(run, { cache = ':memory:', timeoutMs = 60000, python = null, selected = lock, readPolicy = defaultReadPolicy, adviceOnly = false } = {}) {
    requireValue([defaultReadPolicy, 'lora', 'assisted'].includes(readPolicy), 'invalid_read_policy')
    this.#readPolicy = readPolicy
    this.#adviceOnly = adviceOnly
    this.run = run && resolve(run)
    this.cache = cache
    this.python = python
    this.selected = selected
    this.timeoutMs = timeoutMs
  }

  #revision(slot, profile) {
    if (!this.python) return runId
    return indexRevision(profile === 'frozen' ? 'R' : slot, this.selected)
  }

  #bundle(profile, mode) {
    const version = this.python ? 'emx-' + this.selected.version : runId
    return version + '_' + names[profile].replace('__', '_') + '__' + mode
  }

  model(slot, mode, { scope = 'fixture', version } = {}) {
    const profile = chooseProfile(slot, mode, version)
    requireValue(['lora', 'hybrid', 'frozen'].includes(mode), 'invalid_model_mode')
    requireValue(!this.python || profile !== 'r2', 'unavailable_profile')
    const bundle = this.#bundle(profile, slot === 'T' ? 'events' : mode)
    return {
      bundle_id: bundle, mode: slot === 'T' ? 'events' : mode, profile,
      infer: request => {
        requireValue(request.slot === slot, 'request_mismatch')
        const clean = modelInput(request)
        const call = () => this.#send({ id: randomUUID(), request: clean, revision: this.#revision(slot, profile), profile,
          bundle, mode, scope })
        const result = this.#tail.then(call)
        this.#tail = result.catch(() => {})
        return result.then(value => validatePrediction(clean, value, bundle))
      },
    }
  }

  // Private, immutable pool from a verified engine generation. Callers on the
  // public socket cannot submit candidate records, identifiers or a generation.
  projected(slot, scope, candidates, query, at, traceId, skip = [], kind, execution) {
    requireValue(slot === 'R' || slot === 'W', 'invalid_slot')
    const mode = projectedMode(slot, kind, this.#readPolicy)
    const profile = chooseProfile(slot, mode)
    const bundle = this.#bundle(profile, mode)
    const timing = execution?.timing
    const entered = timing && performance.now()
    const call = async () => {
      if (timing) timing.queueMs = Math.round((performance.now() - entered) * 100) / 100
      // Check after queueing. Never spend CPU on a draft for a generation
      // already replaced or a caller that left while waiting for this pipe.
      execution?.check?.()
      const recent = this.#prepared.get(profile) ?? []
      const hit = recent.find(entry => entry.candidates === candidates && entry.scope === scope &&
        entry.slot === slot && entry.mode === mode)
      const keep = recent.find(entry => entry !== hit)
      if (timing) timing.poolHit = Boolean(hit)
      const generation = hit?.generation ?? randomUUID()
      const row = { slot, trace_id: traceId, input_text: query, as_of: at }
      const request = hit ? row : modelInput({ ...row, candidates })
      // Internal only. A fragment must occur verbatim in the actual request.
      if (execution?.subject !== undefined) {
        requireValue(slot === 'R' && mode === 'fusion' && typeof execution.subject === 'string' &&
          execution.subject.length > 0 && execution.subject.length <= 384 &&
          query.includes(execution.subject), 'invalid_request')
        request.subject = execution.subject
      }
      const compare = execution?.compareGroups === true
      if (compare) {
        requireValue(slot === 'R' && mode === 'fusion' && !skip.length && !request.subject &&
          query.length <= 384 && candidates.length > 12 && candidates.length <= 64, 'invalid_request')
        request.compare_groups = true
      }
      this.#prepared.delete(profile)
      const result = await this.#send({ id: randomUUID(), revision: this.#revision(slot, profile), profile,
        bundle, request, scope, mode, generation, skip, retain: keep?.generation })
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
      const validated = validatePrediction({ ...row, candidates: pool, compare_groups: compare }, result, bundle)
      const current = hit ?? { slot, scope, candidates, generation, mode }
      this.#prepared.set(profile, keep ? [current, keep] : [current])
      return validated
    }
    const result = this.#tail.then(call)
    this.#tail = result.catch(() => {})
    return result
  }

  // Veto only, after the normal R ranking. Never replaces the prepared
  // generation, selects another document, or writes a query to the index.
  comparisonEvidence(subject, heading, alternatives, execution, minimumLead, context) {
    const call = async () => {
      execution?.check?.()
      requireValue(this.#readPolicy === 'fusion' && !this.#adviceOnly &&
        Array.isArray(alternatives) && alternatives.length <= 20 &&
        (minimumLead === undefined || (Number.isFinite(minimumLead) && minimumLead > 0 &&
          minimumLead <= 2 && alternatives.length > 0)) &&
        [subject, heading, ...alternatives].every(v => typeof v === 'string' && v.length > 0 && v.length <= 160),
        'invalid_request')
      // Another request may have replaced the prepared pool while this
      // comparison was queued. In that case compute it without reusing data.
      const active = context && this.#prepared.get('frozen')?.find(entry =>
        entry.slot === 'R' && entry.mode === 'fusion' &&
        entry.candidates === context.pool && entry.scope === context.scope)
      const proof = await this.#send({ id:randomUUID(), profile:'frozen', mode:'comparison_evidence',
        ...(active && { scope:active.scope, generation:active.generation }),
        request:{ slot:'R', subject, heading, alternatives, minimum_lead:minimumLead } })
      execution?.check?.()
      return validateComparison(proof, alternatives.length)
    }
    const result = this.#tail.then(call)
    this.#tail = result.catch(() => {})
    return result
  }

  async #send(message) {
    requireValue(!this.#closed, 'runtime_closed')
    requireValue(!this.#adviceOnly || message.request.slot === 'W', 'request_mismatch')
    requireValue(this.run, 'missing_run')
    try {
      if (this.python && !this.#verified.has('public')) {
        await verifyTree(this.run, this.selected)
        this.#verified.add('public')
      } else if (!this.python && !this.#verified.has(message.profile)) {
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
    if (!this.python) mkdirSync(local, { recursive: true, mode: 0o700 })
    const args = ['-I', '-B', '-u', worker, this.cache]
    if (this.python) args.push('--release')
    if (this.python && this.#adviceOnly) args.push('--advice-only')
    const child = spawn(this.python || join(local, 'cpu/bin/python'), args, {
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
      if (reply.error) pending.reject(Object.assign(new ReplayError(indexCause(reply.error)),
        { indexStage: indexStage(reply.stage) }))
      else pending.resolve(reply.result)
    })
  }

  #stop(code) {
    this.#prepared.clear()
    const child = this.#child
    this.#child = undefined
    this.#verified.clear()
    if (this.#pending) {
      clearTimeout(this.#pending.timer)
      this.#pending.reject(Object.assign(new ReplayError(code), { indexStage: 'process' }))
      this.#pending = undefined
    }
    child?.kill('SIGKILL')
  }

  close() {
    this.#closed = true
    this.#stop('runtime_closed')
  }
}
