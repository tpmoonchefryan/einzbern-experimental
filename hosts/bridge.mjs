import { randomUUID, createHmac } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
export async function hosted(request, resolveCurrent) {
  if (process.env.EINZBERN_HOME && process.env.EINZBERN_HOME !== device) throw Error('different_device')
  const { bindingFor, sourceProof, confirmScope } = await import('../engine/identity.mjs')
  const binding = await bindingFor(request, resolveCurrent)
  const proof = await sourceProof(binding, device)
  const { cwd, workspace, ...fields } = request
  const meta = { ...fields, project: binding.entry.projectId, workspaceId: binding.libraryId, epoch: proof.key }
  if (!consent(directory)) delete meta.session
  const timeout = request.slot === 'W' ? 60000 : 1000
  let reply
  try {
    reply = await send(meta, timeout)
  } catch (error) {
    if (error.message !== 'need_projection') throw error
    const { buildGeneration, publication } = await import('../engine/generation.mjs')
    const generation = await buildGeneration(binding, device, new Date().toISOString(), proof)
    await confirmScope(request, resolveCurrent, binding, proof, device)
    reply = await send({ ...meta, projection: publication(generation) }, Math.max(timeout, 6500))
  }
  if (reply.epoch !== proof.key) throw Error('snapshot_changed')
  await confirmScope(request, resolveCurrent, binding, proof, device)
  return reply
}

export async function attempt(request, resolveCurrent) {
  if (process.env.EMX_NATIVE_RECALL === '1') return
  try {
    const answer = await hosted({ ...request, slot: 'R' }, resolveCurrent)
    const r = answer.response
    if (r.schemaVersion !== 'tcrn.recall-candidates.v1' || !r.headEventHash ||
        r.governanceReview?.targetProjectId !== request.project ||
        !Array.isArray(r.context) || !r.context.every(line => typeof line === 'string') ||
        !Number.isSafeInteger(r.perPromptBytes) || Buffer.byteLength(r.context.join('\n')) > r.perPromptBytes) return
    if (process.env.EMX_DIAGNOSTIC === '1') process.stderr.write(JSON.stringify(answer.diagnostic) + '\n')
    return r
  } catch (error) {
    if (process.env.EMX_DIAGNOSTIC === '1') process.stderr.write(JSON.stringify({ native: true, reason: error.message }) + '\n')
  }
}

export async function cliAttempt(values) {
  const supported = ['workspace', 'at', 'query', 'project-id', 'view', 'limit', 'status']
  if (Object.keys(values).some(k => !supported.includes(k)) || values.view !== 'candidates' ||
      !values['project-id'] || (values.status && values.status !== 'valid') ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u.test(values.at) ||
      !(Math.abs(Date.now() - Date.parse(values.at)) < 30000) ||
      (values.limit !== undefined && !/^[1-9]\d*$/u.test(values.limit))) return
  return attempt({ cwd: process.cwd(), host: 'cli', project: values['project-id'], workspace: values.workspace,
    query: values.query, at: values.at, limit: Number(values.limit ?? 8) })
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
  throw Error('usage: emx-status | emx-telemetry status|on|off | emx-advise minutes|card | emx-event')
}
