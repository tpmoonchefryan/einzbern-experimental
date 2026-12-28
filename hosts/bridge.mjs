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
    const timer = setTimeout(() => finish(Object.assign(Error('service_deadline'), { socketTimeout: true })), timeout)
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

// The client proves the current binding and source before and after each call.
// The resident resolves its own library path from the device registry.
// A native fallback starts with the same proof as the attempted request.
export async function hosted(request, resolveCurrent, allowNative = false) {
  if (request.slot === 'W') {
    let previous
    return advise(options => {
      const stale = previous
      previous = undefined
      return requestOnce(request, resolveCurrent, false, { ...options, stale, raced(epoch) { previous = epoch } })
    })
  }
  if (request.slot === 'R' || request.slot === 'read')
    return recover('R', control => requestOnce(request, resolveCurrent, allowNative, control))
  return requestOnce(request, resolveCurrent, allowNative)
}

async function requestOnce(request, resolveCurrent, allowNative, control, retain = false) {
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
  if (request.slot === 'R') {
    meta.followIndex = control.followIndex === true
    // Only on the last otherwise-native attempt. Earlier attempts keep
    // their existing index deadlines and retry behavior.
    if (allowNative && !control.retryable(Error('index_building'))) meta.nativeOnPending = true
  }
  if (!consent(directory)) delete meta.session
  if (['R', 'W', 'warm', 'read'].includes(request.slot) && process.env.EMX_DIAGNOSTIC === '1') meta.profile = true
  // A cold service now validates the library before its first R/read frame.
  // Include that work in the original overall read deadline, also on retries.
  const reading = request.slot === 'R' || request.slot === 'read'
  const timeout = request.slot === 'T' ? 15000 : reading ? 6500 : 1000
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
    if ((allowNative || request.slot === 'read') && process.env.EMX_NATIVE_RECALL === '1') throw Error('rules_selected')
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
    if (control?.retryable(error) || !allowNative || request.slot !== 'R' || existsSync(join(device, 'user-disabled')) ||
        ['snapshot_changed', 'targeted_review', 'inactive', 'unregistered_project', 'scope_mismatch',
          'unsafe_source', 'service_deadline'].includes(error.message)) throw error
    const { nativeRecall } = await import('../engine/global-recall.mjs')
    const { withFacts } = await import('../engine/inline-facts.mjs')
    const view = await project()
    const response = await withFacts(view, nativeRecall(view, request), request.at)
    const counts = response.recallCounts
    const route = counts.mandatory > 0 ? 'rules-pinned' : 'native'
    reply = { epoch: proof.key, response, diagnostic: { route, slot: 'R', native: true,
      indexedCount: counts.eligible, selectedCount: counts.ranked, pinnedCount: counts.mandatory,
      head: response.headEventHash, reason: safeReason(error), packedCount: counts.delivered,
      packedBytes: Buffer.byteLength(response.context.join('\n')), count: response.context.length } }
  }
  control?.mark('verify')
  if (reply.epoch !== proof.key) throw Error('snapshot_changed')
  if (reading && reply.response?.workspaceId !== binding.libraryId) throw Error('scope_mismatch')
  if ((request.slot === 'R' || request.slot === 'W') && (reply.response?.governanceReview?.targetProjectId !== meta.project ||
      reply.response.governanceReview?.reasonCode === 'GOVERNANCE_INCOMPLETE')) throw Error('scope_mismatch')
  if (request.slot === 'read' && (reply.diagnostic?.route !== 'resident' || reply.diagnostic.slot !== 'read' ||
      !reply.response.headEventHash || reply.diagnostic.head !== reply.response.headEventHash)) throw Error('wrong_reply')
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
        !['rules-pinned', 'model', 'native'].includes(answer.diagnostic.route) ||
        !Array.isArray(r.context) || !r.context.every(line => typeof line === 'string') ||
        !Array.isArray(r.references) || r.references.length !== r.context.length ||
        r.references.some((row, index) => !row?.source || row.source.workspaceId !== r.workspaceId ||
          !row.ref || !row.revision || !r.context[index].endsWith(' · ' + row.ref)) ||
        !Number.isSafeInteger(r.perPromptBytes) || Buffer.byteLength(r.context.join('\n')) > r.perPromptBytes || r.perPromptBytes <= 0) {
      const { attempts, retries, stage, elapsedMs } = answer.diagnostic
      throw Object.assign(Error('invalid_recall'), { diagnostic: { attempts, retries, stage, elapsedMs } })
    }
    receipt?.source(answer.diagnostic)
    return r
  } catch (error) {
    const reason = safeReason(error)
    // The device may have been disabled while the service was responding.
    // Do not hand the request back to an already-started native reader.
    if (reason === 'USER_DISABLED' || (reason !== 'different_device' && existsSync(join(device, 'user-disabled')))) {
      receipt?.source({ ...error.diagnostic, route: 'error', slot: 'R', reason: 'USER_DISABLED' })
      throw Object.assign(Error('USER_DISABLED'), { reasonCode: 'USER_DISABLED' })
    }
    // A successor may be newer than the fixed request instant. Blindly
    // replaying the old reader would return the work without its decision.
    if (reason === 'snapshot_changed' || error.diagnostic?.retries?.includes('snapshot_changed')) {
      receipt?.source({ ...error.diagnostic, route: 'error', slot: 'R', reason: 'snapshot_changed' })
      throw Object.assign(Error('snapshot_changed. Repeat recall with a fresh --at to verify the current decision.'),
        { reasonCode: 'RECALL_SNAPSHOT_CHANGED' })
    }
    receipt?.source({ ...error.diagnostic, route: 'native', slot: 'R', native: true, reason })
  }
}

export async function cliAttempt(values, receipt) {
  const supported = ['workspace', 'at', 'query', 'project-id', 'view', 'limit', 'status']
  if (Object.keys(values).some(k => !supported.includes(k)) || values.view !== 'candidates' ||
      !values.query?.trim() || !values.query.isWellFormed() || values.query.includes('\0') ||
      (values.status && values.status !== 'valid') ||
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
  if (args[0] === 'emx-event' && args.length === 2 && ['observe', 'observations'].includes(args[1])) {
    const { observationCommand } = await import('../engine/observation.mjs')
    return { response: observationCommand(args[1]) }
  }
  if (args.length === 1 && args[0] === 'emx-status')
    return send({ slot: 'status', ...(process.env.EMX_DIAGNOSTIC === '1' && { profile: true }) }, 3000)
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
  if (args[0] === 'emx-advise' && args.length === 2 && args[1] === 'experience') {
    const { readTaskInput } = await import('./task-input.mjs')
    const { reviewExperience } = await import('./experience.mjs')
    return reviewExperience(readTaskInput(), query => hosted({ ...options, slot: 'W', kind: 'card', query }))
  }
  if (args[0] === 'emx-event' && args.length === 2 && args[1] === 'recheck') {
    const { readTaskInput } = await import('./task-input.mjs')
    const { recheckEvents } = await import('./recheck.mjs')
    const response = await recheckEvents(readTaskInput(), ({ query }) =>
      hosted({ ...options, slot: 'R', query, at: new Date().toISOString() }, undefined, true))
    return { response }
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
  throw Error('usage: emx-status | emx-warm [--wait] | emx-telemetry status|on|off | emx-advise minutes|card|experience | emx-event [recheck|observe|observations]')
}
