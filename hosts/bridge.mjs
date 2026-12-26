import { randomUUID, createHmac } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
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

async function send(request, timeout = 900) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== join(homedir(), '.einzbern')) {
    throw Error('different_device')
  }
  if (!privatePath(directory, false) || !privatePath(socketPath, true)) throw Error('private_socket_required')
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffer = ''
    const timer = setTimeout(() => finish(Error('service_deadline')), timeout)
    const finish = (error, answer) => {
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(answer)
    }
    socket.once('connect', () => {
      try {
        const message = JSON.stringify({ ...request, version, id })
        const mac = createHmac('sha256', readFileSync(join(directory, 'session-key'))).update(message).digest('hex')
        socket.write(mac + message + '\n')
      } catch (err) { finish(err) }
    })
    socket.setEncoding('utf8')
    socket.on('data', part => {
      buffer += part
      if (buffer.length > 1048576) return finish(Error('response_too_large'))
      if (!buffer.endsWith('\n')) return
      try {
        const msg = JSON.parse(buffer)
        if (msg.id !== id || msg.version !== version || !msg.ok) return finish(Error(msg.error || 'wrong_reply'))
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
  if (request.slot === 'W') return advise(options => requestOnce(request, resolveCurrent, false, options))
  return requestOnce(request, resolveCurrent, allowPins)
}

async function requestOnce(request, resolveCurrent, allowPins, advice) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) throw Error('different_device')
  const { bindingFor, sourceProof, confirmScope } = await import('../engine/identity.mjs')
  const binding = await bindingFor(request, resolveCurrent)
  const proof = await sourceProof(binding, device)
  advice?.checkScope(binding, proof)
  const { cwd, workspace, ...fields } = request
  const meta = { ...fields, project: binding.entry.projectId, workspaceId: binding.libraryId, epoch: proof.key }
  if (!consent(directory)) delete meta.session
  // T starts a separate CPU worker only after opt-in. Keep the interactive
  // recall deadline independent of the first shadow event.
  const timeout = request.slot === 'T' ? 15000 : 1000
  let generation
  async function project() {
    const { buildGeneration } = await import('../engine/generation.mjs')
    generation ??= await buildGeneration(binding, device, new Date().toISOString(), proof)
    await confirmScope(request, resolveCurrent, binding, proof, device)
    return generation
  }
  let reply
  try {
    if (allowPins && process.env.EMX_NATIVE_RECALL === '1') throw Error('rules_selected')
    try {
      reply = await send(meta, advice?.remaining() ?? timeout)
    } catch (error) {
      if (error.message !== 'need_projection') throw error
      const { publication } = await import('../engine/generation.mjs')
      reply = await send({ ...meta, projection: publication(await project()) }, advice?.remaining() ?? Math.max(timeout, 6500))
    }
  } catch (error) {
    if (!allowPins || request.slot !== 'R' || existsSync(join(device, 'user-disabled')) ||
        !/[A-Za-z0-9_:/-]+(?:#D\d+)?/iu.test(request.query) ||
        ['snapshot_changed', 'targeted_review', 'inactive', 'unregistered_project'].includes(error.message)) throw error
    const { pinnedResponse } = await import('../policies/availability.mjs')
    const response = pinnedResponse(await project(), request)
    if (!response) throw error
    reply = { epoch: proof.key, response, diagnostic: { route: 'rules-pinned', slot: 'R',
      head: response.headEventHash, reason: safeReason(error), packedCount: response.context.length,
      packedBytes: Buffer.byteLength(response.context.join('\n')), count: response.context.length } }
  }
  if (reply.epoch !== proof.key) throw Error('snapshot_changed')
  await confirmScope(request, resolveCurrent, binding, proof, device)
  return reply
}

function safeReason(error) {
  const text = error.code ?? error.message
  return /^[A-Za-z_]{1,64}$/u.test(text) ? text : 'service_unavailable'
}

export function beginDelivery(host) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) return null
  const debug = process.env.EMX_DIAGNOSTIC === '1' ? data => process.stderr.write(JSON.stringify(data) + '\n') : null
  return delivery(directory, host, debug)
}

export async function attempt(request, resolveCurrent, receipt) {
  try {
    const answer = await hosted({ ...request, slot: 'R' }, resolveCurrent, true)
    const r = answer.response
    if (r.schemaVersion !== 'tcrn.recall-candidates.v1' || !r.headEventHash ||
        r.governanceReview?.targetProjectId !== request.project ||
        !Array.isArray(r.context) || !r.context.every(line => typeof line === 'string') ||
        !Number.isSafeInteger(r.perPromptBytes) || Buffer.byteLength(r.context.join('\n')) > r.perPromptBytes) return
    receipt?.source(answer.diagnostic)
    return r
  } catch (error) {
    receipt?.source({ route: 'native', slot: 'R', native: true, reason: safeReason(error) })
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
    const begin = Date.now()
    let result = await hosted({ ...options, slot: 'warm', start: true })
    const epoch = result.epoch
    while (args[1] === '--wait' && !result.response.indexReady) {
      if (Object.values(result.response.indexes).includes('failed')) throw Error('index_failed')
      if (Date.now() - begin > 3600000) throw Error('index_deadline')
      await delay(1500)
      result = await hosted({ ...options, slot: 'warm', start: false })
      if (result.epoch !== epoch) throw Error('snapshot_changed')
    }
    return { ...result.response, elapsedMs: Date.now() - begin }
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
