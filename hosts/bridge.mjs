import { randomUUID, createHmac } from 'node:crypto'
import { recover, safeReason, warmIndex } from './recovery.mjs'
import { indexFailures, indexStage } from '../runtime/index-evidence.mjs'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { delivery } from '../traces/delivery.mjs'
import { advise } from './advisory.mjs'
import { consent, setTelemetry } from '../traces/consent.mjs'

export const directory = join(homedir(), '.local/share/emx')
export const socketPath = join(directory, 'memory.sock')
export const version = JSON.parse(readFileSync(new URL('../release.json', import.meta.url), 'utf8')).version
const device = join(homedir(), '.einzbern')

function privatePath(path, socket) {
  const st = lstatSync(path)
  return (socket ? st.isSocket() : st.isDirectory()) && st.uid === process.getuid() && (st.mode & 0o077) === 0
}

async function send(request, timeout = 900, build) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== join(homedir(), '.einzbern')) {
    throw Error('different_device')
  }
  if (!privatePath(directory, false) || !privatePath(socketPath, true)) throw Error('private_socket_required')
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffer = '', answered = false, done = false
    let buildError, abandonTimer
    const timer = setTimeout(() => finish(Error('service_deadline')), timeout)
    const finish = (error, answer) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(abandonTimer)
      socket.destroy()
      if (buildError || error) reject(buildError ?? error)
      else resolve(answer)
    }
    const encode = frame => {
      const message = JSON.stringify({ ...frame, version, id })
      const mac = createHmac('sha256', readFileSync(join(directory, 'session-key'))).update(message).digest('hex')
      return mac + message + '\n'
    }
    socket.once('connect', () => {
      try { socket.write(encode(build ? { ...request, inline: true } : request)) }
      catch (err) { finish(err) }
    })
    socket.setEncoding('utf8')
    socket.on('data', async part => {
      buffer += part
      if (buffer.length > 1048576) return finish(Error('response_too_large'))
      if (!buffer.endsWith('\n')) return
      try {
        const msg = JSON.parse(buffer)
        if (msg.id !== id || msg.version !== version) return finish(Error('wrong_reply'))
        if (buildError) return finish(buildError)
        if (msg.error === 'need_projection' && msg.inline === true) {
          if (!build || answered || msg.ok) return finish(Error('wrong_reply'))
          answered = true
          buffer = ''
          // Keep the original connection and deadline, including the time
          // spent validating the library. Never reuse an expired projection.
          try {
            const projection = await build()
            if (!done) socket.write(encode({ projection }))
          } catch (error) {
            if (done || socket.destroyed) return finish(error)
            // Let the service distinguish a verified source change from a
            // dead builder before EOF wakes the rest of the group. Never
            // replace our original error or extend the request deadline.
            buildError = error
            abandonTimer = setTimeout(() => finish(error), 250)
            socket.write(encode({ abandon: true, changed: error.message === 'snapshot_changed' }))
          }
          return
        }
        if (!msg.ok) {
          const err = Error(msg.error || 'wrong_reply')
          if (request.profile === true && msg.indexStage !== undefined && indexFailures.includes(msg.error))
            err.indexStage = indexStage(msg.indexStage)
          if (msg.error === 'need_projection') err.owner = id
          return finish(err)
        }
        finish(null, msg)
      } catch (err) { finish(err) }
    })
    socket.once('error', finish)
    socket.once('end', () => finish(Error('service_closed')))
  })
}

// Only the already authorized engine process opens the current library.
// Each invocation proves both project binding and source identity independently.
// On a cache miss publish the validated projection once over the private pipe.
export async function hosted(request, resolveCurrent, allowPins = false) {
  if (request.slot === 'W') {
    let previous
    return advise(options => {
      const stale = previous
      previous = undefined
      return requestOnce(request, resolveCurrent, false, { ...options, stale, raced(epoch) { previous = epoch } })
    })
  }
  if (request.slot === 'R') return recover('R', control => requestOnce(request, resolveCurrent, allowPins, control))
  return requestOnce(request, resolveCurrent, allowPins)
}

async function requestOnce(request, resolveCurrent, allowPins, control, retain = false) {
  control?.mark('binding')
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) throw Error('different_device')
  const { bindingFor, sourceProof, confirmScope } = await import('../engine/identity.mjs')
  const binding = await bindingFor(request, resolveCurrent)
  control?.mark('inventory')
  const proof = await sourceProof(binding, device)
  control?.checkScope(binding, proof)
  const { cwd, workspace, ...fields } = request
  const meta = { ...fields, project: binding.entry.projectId, workspaceId: binding.libraryId, epoch: proof.key }
  if (request.slot === 'W' && control.stale && control.stale !== proof.key) meta.stale = control.stale
  if (request.slot === 'R') meta.followIndex = control.followIndex === true
  if (!consent(directory)) delete meta.session
  if (['R', 'W', 'warm'].includes(request.slot) && process.env.EMX_DIAGNOSTIC === '1') meta.profile = true
  // T starts a separate CPU worker only after opt-in. Keep the interactive
  // recall deadline independent of the first shadow event.
  const timeout = request.slot === 'T' ? 15000 : meta.followIndex ? 3100 : 1000
  const limit = ms => request.slot === 'W' ? control.remaining() : Math.min(ms, control?.remaining() ?? ms)
  let generation, projectionSource
  async function project() {
    control?.mark('projection')
    const { buildGeneration } = await import('../engine/generation.mjs')
    const { localRestart } = await import('../engine/restart.mjs')
    const record = localRestart(directory, version, binding, proof)
    const since = Date.now()
    if (!generation) {
      generation = record?.restore()
      projectionSource = generation ? 'verified_restart' : 'engine'
      generation ??= await buildGeneration(binding, device, new Date(since).toISOString(), proof)
    }
    await confirmScope(request, resolveCurrent, binding, proof, device)
    if (retain && request.slot === 'warm' && projectionSource === 'engine' && record?.save(generation, since))
      projectionSource = 'engine_saved'
    if (!generation.valid()) throw Error('snapshot_changed')
    control?.projection?.(projectionSource)
    return generation
  }
  async function build() {
    const { publication } = await import('../engine/generation.mjs')
    const projection = publication(await project())
    control?.mark('publish')
    control?.remaining()
    return projection
  }
  let reply
  try {
    if (allowPins && process.env.EMX_NATIVE_RECALL === '1') throw Error('rules_selected')
    try {
      control?.mark('request')
      reply = await send(meta, limit(timeout), meta.slot === 'W' ? build : undefined)
    } catch (error) {
      if (error.message !== 'need_projection') throw error
      try {
        const projection = await build()
        reply = await send({ ...meta, projection }, limit(Math.max(timeout, 6500)))
      } catch (failure) {
        // Let other clients start fresh proofs immediately on a raced build.
        // No draft, generation or error text is sent. A lost notice is bounded
        // by the service lease and must never mask this caller's own error.
        if (meta.slot === 'W' && error.owner) {
          try {
            await send({ slot: 'W', project: meta.project, workspaceId: meta.workspaceId,
              epoch: meta.epoch, abandon: error.owner, changed: failure.message === 'snapshot_changed' },
              Math.min(250, control.remaining()))
          } catch { /* best effort */ }
        }
        throw failure
      }
    }
  } catch (error) {
    // Attribute the failed worker to the local request, never to a value
    // supplied by the peer. The stage does not authorize any retry.
    if (error.indexStage !== undefined && (request.slot === 'W' || request.slot === 'R')) {
      const key = request.slot === 'W' ? request.kind : 'R'
      control?.indexFailure(0, { [key]: 'failed' }, { [key]: safeReason(error) }, { [key]: error.indexStage })
    }
    if (control?.retryable(error) || !allowPins || request.slot !== 'R' || existsSync(join(device, 'user-disabled')) ||
        !/[A-Za-z0-9_:/-]+(?:#D\d+)?/iu.test(request.query) ||
        ['snapshot_changed', 'targeted_review', 'inactive', 'unregistered_project', 'scope_mismatch', 'unsafe_source'].includes(error.message)) throw error
    const { pinnedResponse } = await import('../policies/availability.mjs')
    const response = pinnedResponse(await project(), request)
    if (!response) throw error
    reply = { epoch: proof.key, response, diagnostic: { route: 'rules-pinned', slot: 'R',
      head: response.headEventHash, reason: safeReason(error), packedCount: response.context.length,
      packedBytes: Buffer.byteLength(response.context.join('\n')), count: response.context.length } }
  }
  control?.mark('verify')
  if (reply.epoch !== proof.key) throw Error('snapshot_changed')
  try {
    await confirmScope(request, resolveCurrent, binding, proof, device)
  } catch (error) {
    if (error.message === 'snapshot_changed') control?.raced?.(proof.key)
    throw error
  }
  if (process.env.EMX_DIAGNOSTIC === '1' && projectionSource)
    reply.diagnostic = { ...reply.diagnostic, projectionSource }
  return reply
}

export function beginDelivery(host) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) return null
  const debug = process.env.EMX_DIAGNOSTIC === '1' ? data => process.stderr.write(JSON.stringify(data) + '\n') : null
  return delivery(directory, host, debug, !existsSync(join(device, 'user-disabled')))
}

export async function attempt(request, resolveCurrent, receipt) {
  try {
    const answer = await hosted({ ...request, slot: 'R' }, resolveCurrent, true)
    const r = answer.response
    if (r?.schemaVersion !== 'tcrn.recall-candidates.v1' || !r.headEventHash ||
        answer.diagnostic.slot !== 'R' || answer.diagnostic.head !== r.headEventHash ||
        !['rules-pinned', 'model'].includes(answer.diagnostic.route) ||
        r.governanceReview?.targetProjectId !== request.project ||
        !Array.isArray(r.context) || !r.context.every(line => typeof line === 'string') ||
        !Number.isSafeInteger(r.perPromptBytes) || Buffer.byteLength(r.context.join('\n')) > r.perPromptBytes || r.perPromptBytes <= 0) {
      const { attempts, retries, stage, elapsedMs } = answer.diagnostic
      throw Object.assign(Error('invalid_recall'), { diagnostic: { attempts, retries, stage, elapsedMs } })
    }
    receipt?.source(answer.diagnostic)
    return r
  } catch (error) {
    receipt?.source({ ...error.diagnostic, route: 'native', slot: 'R', native: true, reason: safeReason(error) })
  }
}

export async function cliAttempt(values, receipt) {
  const supported = ['workspace', 'at', 'query', 'project-id', 'view', 'limit', 'status']
  if (Object.keys(values).some(k => !supported.includes(k)) || values.view !== 'candidates' ||
      !values['project-id'] || (values.status && values.status !== 'valid') ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u.test(values.at) ||
      !(Math.abs(Date.now() - Date.parse(values.at)) < 30000) ||
      (values.limit !== undefined && !/^[1-9]\d*$/u.test(values.limit))) return
  return attempt({ cwd: process.cwd(), host: 'cli', project: values['project-id'], workspace: values.workspace,
    query: values.query, at: values.at, limit: Number(values.limit ?? 8) }, undefined, receipt)
}

export async function manual(args) {
  try {
    return await runManual(args)
  } catch (error) {
    if (process.env.EMX_DIAGNOSTIC === '1' && ['emx-advise', 'emx-warm'].includes(args[0])) {
      const failure = error.diagnostic ?? { route: 'error', slot: args[0] === 'emx-warm' ? 'warm' : 'W',
        reason: safeReason(error), stage: 'input', attempts: 0, retries: [], elapsedMs: 0 }
      process.stderr.write(JSON.stringify(failure) + '\n')
    }
    throw error
  }
}

async function runManual(args) {
  if (args.length === 1 && args[0] === 'emx-status') return send({ slot: 'status' }, 3000)
  if (args[0] === 'emx-telemetry' && args.length === 2 && ['status', 'on', 'off'].includes(args[1])) {
    if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) throw Error('different_device')
    if (args[1] !== 'status') setTelemetry(directory, args[1] === 'on')
    const enabled = Boolean(consent(directory))
    const live = await send({ slot: 'status' }, 3000).catch(() => null)
    return { enabled, resident: live?.response?.telemetry ?? null, default: false }
  }
  const options = { cwd: process.cwd(), host: 'cli' }
  if (args[0] === 'emx-warm' && (args.length === 1 || args.length === 2 && args[1] === '--wait')) {
    const wait = args[1] === '--wait'
    const result = await warmIndex((start, control) =>
      requestOnce({ ...options, slot: 'warm', start, wait }, undefined, false, control, start && wait), wait)
    return { ...result.response, elapsedMs: result.diagnostic.elapsedMs,
      ...(process.env.EMX_DIAGNOSTIC === '1' ? { diagnostic: result.diagnostic } : {}) }
  }
  if (args[0] === 'emx-advise' && args.length === 2 && ['minutes', 'card'].includes(args[1])) {
    const result = await hosted({ ...options, slot: 'W', kind: args[1], query: readFileSync(0, 'utf8').trim() })
    if (!consent(directory) && process.env.EMX_DIAGNOSTIC !== '1') return { response: result.response }
    return result
  }
  if (args[0] === 'emx-event' && args.length === 1) {
    if (!consent(directory)) return { response: { action: 'silent', recorded: false } }
    const { session, event_features } = JSON.parse(readFileSync(0, 'utf8'))
    return hosted({ ...options, slot: 'T', session, event_features })
  }
  throw Error('usage: emx-status | emx-warm [--wait] | emx-telemetry status|on|off | emx-advise minutes|card | emx-event')
}
