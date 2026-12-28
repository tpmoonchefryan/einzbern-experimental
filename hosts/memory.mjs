import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:net'
import { chmodSync, existsSync, lstatSync, readFileSync, unlinkSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { continuation, draftTickets, projectionGate } from './projections.mjs'
import { indexFailures, indexStage } from '../runtime/index-evidence.mjs'
import { admission } from './admission.mjs'
import { adviceWorkers } from './writers.mjs'
import { createReaderCache } from '../engine/reader-cache.mjs'
import { withFacts } from '../engine/inline-facts.mjs'
import { readRegistry } from '../.baselines/einzbern/dist/build/packages/core/src/registry.js'
import { labPath, labRoot } from '../engine/lab.mjs'
import { createIndex, indexWait } from '../policies/availability.mjs'
import { decide, forAdvice } from '../policies/resident.mjs'
import { replay } from '../policies/replay.mjs'
import { trigger } from './protocol.mjs'
import { ReplayError, requireValue, writePolicies } from '../runtime/contract.mjs'
import { Resident } from '../runtime/resident.mjs'
import { installedModels } from '../runtime/model-state.mjs'
import { Journal, opaque } from '../traces/store.mjs'
import { consent } from '../traces/consent.mjs'
import { manual, directory, version, socketPath } from './bridge.mjs'

process.umask(0o077)
const home = process.env.EINZBERN_HOME || join(homedir(), '.einzbern')
if (process.platform === 'linux') {
  const lab = labRoot(home)
  labPath(lab, home)
  labPath(lab, directory)
}
const released = installedModels(home)
if (!released) throw new ReplayError('verified_model_required')
const createModel = (readPolicy, adviceOnly = false) => new Resident(released.run, { python: released.python, readPolicy, adviceOnly,
  selected: released.selected, cache: join(directory, 'index.sqlite'), timeoutMs: 1800000 })
// Startup choice only. Socket requests cannot change the policy or the W/T paths.
const reader = createModel(process.env.EMX_RECALL_POLICY)
const writers = adviceWorkers(() => createModel(undefined, true))
const publishing = projectionGate()
const projects = createReaderCache({
  createIndex(gen, key) {
    return createIndex(gen, (slot, pool, id, kind) => {
      const prime = runtime => runtime.projected(slot, gen.indexScope ?? key, pool, 'warm',
        new Date().toISOString(), id, [], kind)
      return slot === 'R' ? prime(reader) : writers.run(kind, prime)
    })
  },
  published(key, gen) {
    publishing.published(key, gen.epoch)
    if (telemetry) telemetry.stats.rebuilds++
  },
})
const drafts = draftTickets()
const secret = randomBytes(32)
let telemetry
let ready = false
const accept = admission()

function recorder() {
  const generation = consent(directory)
  if (generation === (telemetry?.generation ?? null)) return telemetry
  const prior = telemetry
  telemetry = undefined
  prior?.timing?.close()
  prior?.journal.close()
  if (generation) {
    telemetry = { generation, hosts: Object.create(null), turns: new Map(),
      journal: new Journal(directory, 64, () => consent(directory) === generation),
      stats: { served: 0, fallback: 0, failures: {}, rebuilds: 0 } }
  }
  return telemetry
}

function enabled() {
  return !existsSync(join(home, 'user-disabled')) &&
    JSON.parse(readFileSync(join(home, 'engine/current'), 'utf8')).version === version
}

function failure(error) {
  const code = error instanceof ReplayError ? error.message : error.reasonCode || 'service_unavailable'
  const stats = recorder()?.stats
  if (stats) stats.failures[code] = (stats.failures[code] ?? 0) + 1
  return code
}

async function resolveScope(req) {
  const { entries } = await readRegistry(home)
  const matches = entries.filter(item => item.libraryId === req.workspaceId)
  const libraries = entries.filter(item => item.chainRole !== 'coordination')
  const implicit = req.project === null && libraries.length &&
    libraries.every(item => item.libraryId === req.workspaceId)
  // The socket peer never supplies a filesystem path. A caller without a
  // registered project can identify a library only when it is unambiguous.
  requireValue(matches.length && matches.every(entry => entry.libraryPath === matches[0].libraryPath) &&
    (implicit || matches.some(item => (item.projectId ?? null) === req.project)), 'unregistered_project')
  return matches[0].libraryPath
}

async function handle(req, socket) {
  const start = performance.now()
  requireValue(req.version === version && typeof req.id === 'string', 'version_mismatch')
  const current = recorder()
  if (req.slot === 'status') return { response: {
    enabled: enabled(), pid: process.pid, uptime: Math.round(process.uptime()), telemetry: Boolean(current),
    ready, serviceReady: ready, readPolicy: reader.readPolicy, writePolicies,
    modelVersion: released.selected.version, writer: writers.online('minutes') || writers.online('card'),
    writerProcesses: writers.status(),
    ...(current && { ...current.stats, hosts: current.hosts, dropped: current.journal.dropped }),
    projects: [...projects].map(([key, g]) => ({ key: opaque(key), version: g.header.version,
      head: g.header.headEventHash, count: g.eligible.length, epoch: g.epoch, unexpired: g.valid(),
      indexes: g.index.state(), indexErrors: g.index.failures(),
      ...((current || req.profile === true) && { delta:g.delta, bodyCache:g.readBatch.stats() }),
      indexReady: g.valid() && Object.values(g.index.state()).every(s => s === 'ready') })),
  } }
  requireValue(enabled() && ['R', 'W', 'T', 'warm', 'read'].includes(req.slot), 'inactive')
  const libraryPath = await resolveScope(req)
  const key = req.workspaceId
  if (req.slot === 'read') {
    requireValue(req.host === 'cli' && typeof req.full === 'boolean' &&
      typeof req.at === 'string' && Math.abs(Date.now() - Date.parse(req.at)) < 30000 &&
      Array.isArray(req.refs) && req.refs.length && req.refs.length <= 64 &&
      req.refs.every(ref => typeof ref === 'string' && ref.length > 0), 'invalid_request')
    const gen = await projects.resolve(req, libraryPath)
    const bodyStart = performance.now()
    const head = gen.header.headEventHash
    const response = await gen.readBatch(req.refs, { headEventHash:head, at:req.at, full:req.full })
    requireValue(gen.valid() && enabled() && response.headEventHash === head &&
      response.workspaceId === key && response.version === gen.header.version, 'snapshot_changed')
    return { epoch:gen.epoch, response, diagnostic:{ route:'resident', slot:'read', head,
      service_ms:performance.now() - start, body_ms:performance.now() - bodyStart } }
  }
  if (req.slot === 'W') {
    requireValue(typeof req.epoch === 'string' && /^[a-f0-9]{64}$/u.test(req.epoch), 'invalid_request')
    if (req.abandon) {
      requireValue(typeof req.abandon === 'string' && req.abandon.length === 36, 'invalid_request')
      publishing.abandoned(key, req.epoch, req.abandon, req.changed === true)
      return { response: {} }
    }
    requireValue(['minutes','card'].includes(req.kind), 'invalid_write_kind')
    requireValue(!socket.destroyed, 'service_closed')
  }
  if (req.slot === 'T') {
    const silent = { epoch: req.epoch, response: { action: 'silent', recorded: false } }
    if (!current || current !== recorder()) return silent
    const { turns, journal } = current
    requireValue(typeof req.session === 'string' && req.session.length > 0, 'missing_session')
    const session = opaque(key + '/' + req.project + '/' + req.session)
    const row = { slot: 'T', input_text: '', trace_id: req.id, candidates: [], event_features: req.event_features,
      as_of: new Date().toISOString(), guard: { snapshot: 'event-only', review: 'fixture-cleared', mandatory: [] } }
    current.timing ??= createModel()
    const output = await replay(row, { mode: 'shadow', model: current.timing.model('T', 'hybrid', { scope: session }) })
    if (current !== recorder()) return silent
    output.trace.source = 'host_event'
    output.trace.project = req.project
    output.trace.trigger = trigger(req.event_features, turns.get(session))
    if (turns.size >= 256) turns.delete(turns.keys().next().value)
    turns.set(session, req.event_features.turn_idx)
    journal.enqueue(output, { host: req.event_features.host, emitted: false, session: req.session,
      turn: req.event_features.turn_idx })
    return { epoch: req.epoch, response: { action: 'silent', trace_id: req.id, fallback: output.trace.fallback } }
  }
  if (req.slot === 'warm') {
    requireValue(req.host === 'cli', 'invalid_request')
    const gen = req.projection ? await projects.resolve(req, libraryPath) : projects.lookup(req, libraryPath)
    // A client publication contains only the visible pool. Build the resident
    // authority once, without making the socket carry the underlying records.
    if (req.start) projects.prepare(req, libraryPath).catch(failure)
    if (req.wait === true) writers.retain()
    const initial = gen.index.state()
    for (const kind of ['R', 'minutes', 'card']) {
      // A disk index can be valid after the process that built it has
      // exited. Only an explicit wait requests a fresh worker in this case.
      const refresh = req.wait === true && kind !== 'R' && initial[kind] === 'ready' &&
        !writers.online(kind) && forAdvice(gen, kind).length > 0
      if (req.start || refresh) gen.index.start(kind, refresh).catch(failure)
    }
    const indexes = gen.index.state()
    return { epoch: gen.epoch, response: { version: gen.header.version, head: gen.header.headEventHash,
      indexes, sourceReady: projects.ready(req, libraryPath), indexErrors: gen.index.failures(),
      ...(req.profile === true && { indexStages: gen.index.stages() }),
      indexReady: Object.values(indexes).every(state => state === 'ready') } }
  }
  requireValue(typeof req.query === 'string' &&
    req.query.trim() && !req.query.includes('\0') && req.query.isWellFormed() &&
    typeof req.host === 'string' && ['codex', 'antigravity', 'claude-code', 'kiro', 'devin',
      'opencode', 'dsh', 'cli'].includes(req.host), 'invalid_request')
  const timing = req.slot === 'W' && req.profile === true ? { sharedProjection: false } : undefined
  if (req.slot === 'W' && !req.projection) {
    const current = projects.get(key, req.project)
    if (req.stale) drafts.cancel(current, req.stale, req.epoch)
    if (!current || current.epoch !== req.epoch || !current.valid()) {
      const other = publishing.wait(key, req.epoch, req.id, req.inline === true ? socket : undefined)
      if (other) {
        const since = timing && performance.now()
        const result = await other
        requireValue(!socket.destroyed, 'service_closed')
        requireValue(enabled(), 'inactive')
        requireValue(result === 'published', result)
        if (timing) {
          timing.sharedProjection = true
          timing.projectionWaitMs = Math.round((performance.now() - since) * 100) / 100
        }
      }
    }
  }
  // A leader can fail or be superseded before a waiter resumes. The ordinary
  // lookup rechecks the exact epoch and expiry and requests a rebuild on miss.
  const gen = req.slot === 'R' || req.projection
    ? await projects.resolve(req, libraryPath) : projects.lookup(req, libraryPath)
  if (req.slot === 'R' || req.projection) projects.prepare(req, libraryPath).catch(failure)
  const at = req.at || new Date().toISOString()
  const limit = req.limit ?? 8
  requireValue(Number.isSafeInteger(limit) && limit > 0 && Math.abs(Date.now() - Date.parse(at)) < 30000,
    'invalid_request')
  // Hooks cannot deliver an explicit cross-project review. Keep that on the
  // original path and preserve the full CLI evidence on supported requests.
  if (req.host !== 'cli') requireValue(!gen.header.governanceReview.references.length, 'targeted_review')
  const kind = req.slot === 'R' ? 'R' : req.kind
  const pending = req.slot === 'W' && drafts.open(gen)
  const waiting = timing && performance.now()
  const nativeDecisions = req.slot === 'R' &&
    (await import('../engine/global-recall.mjs')).preferNativeDecisions(gen, { ...req, limit })
  const primed = !nativeDecisions && await gen.index.wait(kind, indexWait(req.slot, gen.eligible.length, req.followIndex))
  requireValue(gen.valid() && enabled() && (!pending || pending()), 'snapshot_changed')
  if (!primed && req.slot === 'W') {
    return { epoch: gen.epoch, response: { suggestions: [], fallback: 'index_building',
      headEventHash: gen.header.headEventHash, governanceReview: gen.header.governanceReview },
      diagnostic: { route: 'deferred', slot: 'W', head: gen.header.headEventHash, reason: 'index_building' } }
  }
  if (nativeDecisions || (!primed && req.slot === 'R' && req.nativeOnPending === true)) {
    // The verified pool is already complete. A pending encoder must not
    // force a second materialization of the same library on the client.
    const { nativeRecall } = await import('../engine/global-recall.mjs')
    const response = await withFacts(gen, nativeRecall(gen, { ...req, limit }), at)
    requireValue(gen.valid() && enabled(), 'snapshot_changed')
    const counts = response.recallCounts
    return { epoch:gen.epoch, response, diagnostic: {
      route: counts.mandatory ? 'rules-pinned' : 'native', slot:'R', native:true,
      reason:nativeDecisions ? 'literal_decisions' : 'index_building', head:response.headEventHash, service_ms:performance.now() - start,
      indexedCount:counts.eligible, selectedCount:counts.ranked, pinnedCount:counts.mandatory,
      packedCount:counts.delivered, packedBytes:Buffer.byteLength(response.context.join('\n')),
      count:response.context.length } }
  }
  requireValue(primed, 'index_building')
  if (timing) timing.indexMs = Math.round((performance.now() - waiting) * 100) / 100
  const execution = req.slot === 'W' ? { timing, check() {
    requireValue(enabled(), 'inactive')
    requireValue(!socket.destroyed, 'service_closed')
    requireValue(gen.valid() && pending(), 'snapshot_changed')
  } } : undefined
  const predict = runtime => decide(gen, runtime, { ...req, at, limit }, start, execution)
  const output = await (req.slot === 'R' ? predict(reader) : writers.run(kind, predict))
  requireValue(enabled() && gen.valid(), 'snapshot_changed')
  const bodyStart = performance.now()
  const response = req.slot === 'R' ? await withFacts(gen, output.response, at) : output.response
  requireValue(enabled() && gen.valid(), 'snapshot_changed')
  const trace = output.trace
  const diagnostic = { route: 'model', slot: req.slot, head: gen.header.headEventHash, trace: trace.trace_id,
    service_ms: Math.round((performance.now() - start) * 100) / 100,
    ...(timing && { workerTiming: timing }),
    policy: trace.applied_mode, selection: trace.model.selection, modelReason: trace.model.reason,
    indexedCount: trace.model.indexed, selectedCount: trace.model.selected.length,
    ...(req.slot === 'R' ? { pinnedCount: trace.mandatory.length, packedCount: response.context.length,
      packedBytes: Buffer.byteLength(response.context.join('\n')), outputReason: response.reasonCode,
      body_ms:performance.now() - bodyStart, inlineCount:response.references?.filter(r => r.inline).length ?? 0 }
      : { suggestionCount: output.response.suggestions.length }),
    inference_ms: trace.model.elapsed_ms + (trace.model.retry?.elapsed_ms ?? 0), count: trace.model.indexed, model: trace.model.bundle_id }
  return { epoch: req.epoch, response, diagnostic, sent(bytes) {
    if (!current || current !== recorder()) return
    const { stats, hosts, journal } = current
    stats.served++
    hosts[req.host] = (hosts[req.host] ?? 0) + 1
    stats.last = { ...diagnostic, host: req.host }
    // The journal gets counts only. Keep the inline body out of the trace.
    const event = req.slot === 'R' ? { ...output, result:{ ...output.result, bytes:diagnostic.packedBytes },
      trace:{ ...trace, elapsed_ms:diagnostic.service_ms } } : output
    journal.enqueue(event, { host: req.host, emitted: true, bytes,
      session: req.session, fingerprint: opaque(req.query) })
  } }
}

const server = createServer(socket => {
  const ticket = accept()
  if (!ticket) return socket.destroy()
  socket.once('close', ticket.release)
  socket.on('error', () => socket.destroy())
  socket.setTimeout(65000, () => socket.destroy())
  let raw = '', pending
  socket.setEncoding('utf8')
  async function answer(chunk) {
    if (!ticket.extend(Buffer.byteLength(chunk))) return socket.destroy()
    raw += chunk
    if (!chunk.includes('\n')) return
    socket.off('data', answer)
    let id, req
    try {
      const body = raw.slice(64, -1)
      const tag = createHmac('sha256', secret).update(body).digest()
      const got = Buffer.from(raw.slice(0, 64), 'hex')
      requireValue(got.length === 32 && timingSafeEqual(got, tag), 'invalid_sender')
      const frame = JSON.parse(body)
      req = pending ? continuation(pending, frame) : frame
      id = req.id
      const { sent, ...result } = await handle(req, socket)
      if (socket.destroyed) return
      const line = JSON.stringify({ id, version, ok: true, ...result }) + '\n'
      socket.end(line, () => sent?.(Buffer.byteLength(line)))
    } catch (error) {
      const miss = error.message === 'need_projection'
      // Exactly one additional signed frame on the original connection.
      // Admission counts both frames against the same ticket and size limit.
      if (miss && !pending && !socket.destroyed && req?.slot === 'W' &&
          req.inline === true && !req.projection && !req.abandon) {
        pending = req
        raw = ''
        socket.on('data', answer)
        socket.write(JSON.stringify({ id, version, error: 'need_projection', inline: true }) + '\n')
        return
      }
      if (!miss && telemetry) telemetry.stats.fallback++
      const code = miss ? 'need_projection' : failure(error)
      const worker = req?.profile === true && (req.slot === 'R' || req.slot === 'W') &&
        indexFailures.includes(code) && error.indexStage !== undefined
      if (!socket.destroyed) socket.end(JSON.stringify({ id, version, error: code,
        ...(worker ? { indexStage: indexStage(error.indexStage) } : {}) }) + '\n')
    }
  }
  socket.on('data', answer)
})

const st = lstatSync(directory)
requireValue(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0, 'untrusted_state')
const previous = lstatSync(socketPath, { throwIfNoEntry: false })
if (previous) {
  requireValue(previous.isSocket() && previous.uid === process.getuid(), 'socket_conflict')
  try {
    await manual(['emx-status'])
    throw Error('already running')
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error
    unlinkSync(socketPath)
  }
}
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600)
  const keyFile = join(directory, 'session-key')
  const temp = keyFile + '.' + process.pid
  writeFileSync(temp, secret, { flag: 'wx', mode: 0o600 })
  renameSync(temp, keyFile)
  if (enabled()) {
    reader.model('R', reader.readPolicy === 'fusion' ? 'frozen' : 'lora').infer({ slot: 'R', trace_id: 'preload', as_of: new Date().toISOString(),
      candidates: [], input_text: 'preload' }).then(() => { ready = true }, failure)
  }
})
function close() {
  reader.close()
  writers.close()
  telemetry?.timing?.close()
  telemetry?.journal.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1000).unref()
}
process.once('SIGINT', close)
process.once('SIGTERM', close)
