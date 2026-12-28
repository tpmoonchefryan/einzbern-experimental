import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { openLibrary } from '../engine/library.mjs'
import { prime, readDelivered } from '../engine/operations.mjs'
import { live } from '../policies/live.mjs'
import { replay } from '../policies/replay.mjs'
import { fixtures, local, runId } from '../runtime/antigravity.mjs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'
import { Resident } from '../runtime/resident.mjs'
import { diagnose } from '../traces/diagnose.mjs'
import { Journal, opaque } from '../traces/store.mjs'
import { fingerprint, loadSample, reviewedExample, storeSample } from '../training/samples.mjs'
import { hookOutput, promptOf, trigger } from './protocol.mjs'
import { completeLive } from './reference.mjs'

const options = Object.fromEntries([
  'mode', 'r-mode', 'w-mode', 't-mode', 'shadow-mode', 'version', 'run', 'input', 'fixtures', 'selection',
  'budget', 'limit', 'timeout', 'view', 'workspace', 'project-id', 'cwd', 'at', 'query', 'kind', 'host',
  'status', 'governance-project-id',
  'trace-id', 'note', 'ref', 'session', 'receipt', 'days', 'task', 'state', 'correlation-id',
].map(key => [key, { type: 'string' }]))
for (const key of ['trace', 'no-trace', 'capture', 'approved', 'live', 'help', 'diagnostic']) options[key] = { type: 'boolean' }

function usage() {
  console.log(`E+M Experimental · isolated entry
  ./emx demo [--mode rules|shadow|lora|hybrid|frozen] [--fixtures R|W|T]
  ./emx serve [--input FILE] [--r-mode lora] [--w-mode shadow] [--t-mode shadow]
  ./emx serve --live --r-mode lora --w-mode lora --t-mode shadow
  ./emx recall --query TEXT [--view candidates] [--mode shadow] [--diagnostic]
  ./emx prime [--run DIRECTORY]
  ./emx read --trace-id ID --ref REF
  ./emx advise --kind minutes|card --mode lora < draft.txt
  ./emx hook --host codex|antigravity [--mode shadow] < prompt.json
  ./emx feedback --trace --trace-id ID --ref REF --note TEXT
  ./emx evidence --trace --trace-id ID --kind ack|read|action|write|outcome --receipt ID [--ref REF]
  ./emx inspect --trace-id ID [--ref REF]
  ./emx review [--days 7]
  ./emx compare --trace [--input FILE] --trace-id ID --mode lora
  ./emx export --approved --trace-id ID --kind LABEL --ref REF
Tracing is off by default. --trace opts in for this invocation only. --no-trace prevents recording.
Model commands read the original pinned run via --run or EMX_RUN. No commands install hooks or write to E.`)
}

function number(value, fallback, min = 1) {
  if (value === undefined) return fallback
  requireValue(/^\d+$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min, 'invalid_number')
  return Number(value)
}

function modeFor(args, slot) {
  const mode = args[slot.toLowerCase() + '-mode'] ?? args.mode ?? 'rules'
  requireValue(['rules', 'shadow', 'lora', 'hybrid', 'frozen'].includes(mode), 'invalid_mode')
  return mode
}

async function* rows(args, run, command) {
  if (args.fixtures) {
    requireValue(!args.input && run && ['R', 'W', 'T'].includes(args.fixtures), 'invalid_fixture_selection')
    for (const row of await fixtures(run, args.fixtures)) {
      yield { ...row, guard: { review: 'fixture-cleared', snapshot: runId, mandatory: [] } }
    }
    return
  }
  const file = args.input ?? (command === 'demo' ? new URL('../examples/recall.ndjson', import.meta.url) : undefined)
  const lines = createInterface({ input: file ? createReadStream(file) : process.stdin })
  let received = false
  for await (const line of lines) {
    if (!line.trim()) continue
    received = true
    yield JSON.parse(line)
  }
  requireValue(received, 'empty_jsonl')
}

function common(args, slot) {
  return {
    mode: modeFor(args, slot), version: args.version, selection: args.selection ?? 'confidence',
    shadowMode: args['shadow-mode'] ?? 'lora', limit: number(args.limit, undefined),
  }
}

function metadata(args, extra = {}) {
  return { host: args.host ?? 'cli', task: args.task, session: args.session,
    correlationId: args['correlation-id'], ...extra }
}

function traceCommand(journal, command, args) {
  const id = args['trace-id']
  if (command === 'export') {
    requireValue(args.approved, 'needs_reviewed_label')
    return reviewedExample(loadSample(journal.directory, id), journal.history(id), args.kind, args.ref)
  }
  if (command === 'review') return journal.review(number(args.days, 7))
  if (command === 'inspect') {
    const history = journal.history(id)
    return args.ref ? diagnose(history, args.ref) : history
  }
  requireValue(command === 'feedback' || args.kind && args.kind !== 'feedback', 'invalid_evidence')
  return journal.attach(id, { kind: command === 'feedback' ? 'feedback' : args.kind,
    note: args.note, ref: args.ref, session: args.session, evidence: args.receipt })
}

async function runLab(runtime, journal, command, args, run) {
  const seen = new Set()
  const previous = new Map()
  const comparison = command === 'compare' ? journal.history(args['trace-id']) : null
  const source = comparison?.find(e => e.kind === 'opportunity')?.payload
  let matched = false
  const sourceRows = comparison && !args.input && !args.fixtures ?
    [loadSample(journal.directory, args['trace-id'])] : rows(args, run, command)
  for await (const raw of sourceRows) {
    const sample = raw.trace_id
    if (comparison && sample !== args['trace-id'] && fingerprint(raw) !== source.fingerprint) continue
    requireValue(!seen.has(sample), 'duplicate_request')
    seen.add(sample)
    const config = common(args, raw.slot)
    if (comparison) {
      requireValue(source.source === 'fixture' && raw.guard?.snapshot === source.snapshot &&
        source.fingerprint === fingerprint(raw), 'snapshot_mismatch')
      const pool = comparison.find(e => e.kind === 'pool').payload.candidates
      requireValue(pool.length === raw.candidates.length && raw.candidates.every((c, i) =>
        c.ref === pool[i][0] && c.revision === pool[i][1] && c.status === pool[i][2]), 'snapshot_mismatch')
      matched = true
    }
    const id = comparison || args.fixtures || !args.input && command === 'demo' ? randomUUID() : sample
    const row = { ...raw, trace_id: id }
    const scope = args.session ?? raw.guard?.snapshot ?? 'fixture'
    const strategy = config.mode === 'shadow' ? config.shadowMode : config.mode
    const model = config.mode === 'rules' ? undefined : runtime.model(row.slot, strategy, {
      scope, version: args.version,
    })
    const output = await replay(row, { ...config, model, budget: number(args.budget, 1600, 0) })
    if (row.slot === 'T') {
      const key = scope + '/' + row.event_features.host
      output.trace.trigger = trigger(row.event_features, previous.get(key))
      previous.set(key, row.event_features.turn_idx)
    }
    if (comparison) {
      const decision = comparison.find(e => e.kind === 'decision').payload
      output.comparison = { original: sample, bundle: decision.bundle_id,
        before: comparison.find(e => e.kind === 'pack').payload.refs,
        feedback: comparison.filter(e => e.kind === 'feedback').map(e => e.payload) }
    }
    if (id !== sample) output.sample_id = sample
    if (args.capture) storeSample(journal.directory, row, id, args.task)
    console.log(JSON.stringify(output))
    journal?.enqueue(output, metadata(args, { turn: raw.event_features?.turn_idx,
      fingerprint: fingerprint(row), captured: Boolean(args.capture) }))
  }
  requireValue(!comparison || matched, 'missing_replay_sample')
}

async function runEngine(runtime, journal, command, args) {
  const delegate = (args.view && args.view !== 'candidates') || (args.status && args.status !== 'valid') ||
    args['governance-project-id']
  requireValue(!delegate || command === 'recall', 'unsupported_view')
  const body = command === 'hook' ? JSON.parse(readFileSync(0, 'utf8')) : null
  const query = body ? promptOf(args.host, body) :
    command === 'advise' ? readFileSync(0, 'utf8').trim() : args.query
  if (body && !query) {
    if (args.host === 'antigravity') console.log('{}')
    return
  }
  const cwd = resolve(args.cwd ?? process.cwd())
  if (body?.cwd) requireValue(resolve(body.cwd) === cwd, 'hook_cwd_mismatch')
  const library = await openLibrary(cwd)
  requireValue(!args.workspace || resolve(args.workspace) === library.path, 'workspace_mismatch')
  requireValue(!args['project-id'] || args['project-id'] === library.projectId, 'scope_mismatch')
  if (delegate) {
    // Historical, preview and cross-project views keep the installed engine's complete wire format.
    requireValue(query, 'missing_query')
    const flags = ['--query', query, '--at', args.at ?? new Date().toISOString(), '--view', args.view ?? 'candidates']
    for (const key of ['limit', 'status', 'governance-project-id']) {
      if (args[key] !== undefined) flags.push('--' + key, args[key])
    }
    console.log(JSON.stringify(await library.invoke('recall', flags)))
    if (args.diagnostic) console.error(JSON.stringify({ applied: 'rules', source: 'installed_engine' }))
    return
  }
  const slot = command === 'advise' ? 'W' : 'R'
  const output = await live(library, runtime, {
    ...common(args, slot), slot, query, at: args.at ?? new Date().toISOString(), kind: args.kind,
  })
  const result = await completeLive(library, cwd, output)
  if (command === 'advise') {
    result.response.trace_id = result.trace.trace_id
    result.response.fallback = result.trace.fallback
  }
  let text = JSON.stringify(result.response)
  if (body) {
    requireValue(!result.response.governanceReview?.references?.length, 'use_cli_for_governance_review')
    text = hookOutput(args.host, result.response.context)
  }
  if (text) await new Promise((ok, fail) => process.stdout.write(text + '\n', error => error ? fail(error) : ok()))
  journal?.enqueue(result, metadata(args, { emitted: Boolean(text), bytes: Buffer.byteLength(text), fingerprint: opaque(query),
    session: body?.session_id ?? args.session }))
  if (args.diagnostic) console.error(JSON.stringify({
    trace_id: result.trace.trace_id, applied: result.trace.applied_mode, coverage: result.trace.coverage,
    fallback: result.trace.fallback, model: result.trace.model?.bundle_id,
    encoded: result.trace.model?.encoded, indexed: result.trace.model?.indexed,
    elapsed_ms: result.trace.elapsed_ms, proposed: result.trace.model?.result?.refs ?? result.trace.model?.result?.suggestions,
  }))
}

async function serveLive(runtime, journal, args) {
  requireValue(!args.input && !args.fixtures && !args.capture, 'live_stdin_only')
  const cwd = resolve(args.cwd ?? process.cwd())
  const library = await openLibrary(cwd)
  requireValue(!args.workspace || resolve(args.workspace) === library.path, 'workspace_mismatch')
  requireValue(!args['project-id'] || args['project-id'] === library.projectId, 'scope_mismatch')
  const cache = {}
  const previous = new Map()
  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    const id = randomUUID()
    if (!line.trim()) continue
    try {
      const request = JSON.parse(line)
      const slot = request?.slot
      requireValue(['R', 'W', 'T'].includes(slot), 'invalid_slot')
      const config = common(args, slot)
      const at = new Date().toISOString()
      let output
      let response
      if (slot === 'T') {
        const session = request.session ?? args.session
        requireValue(typeof session === 'string' && session.length, 'missing_session')
        const row = {
          slot, trace_id: id, as_of: at, input_text: '', candidates: [], event_features: request.event_features,
          guard: { review: 'fixture-cleared', mandatory: [], snapshot: 'event-only' },
        }
        output = await replay(row, { ...config, model: runtime.model('T', 'hybrid', { scope: session }) })
        const key = session + '/' + row.event_features.host
        output.trace.source = 'host_event'
        output.trace.trigger = trigger(row.event_features, previous.get(key))
        previous.set(key, row.event_features.turn_idx)
        response = { action: 'silent' }
      } else {
        output = await live(library, runtime, {
          ...config, cache, at, slot, traceId: id, query: request.input_text, kind: request.kind,
        })
        output = await completeLive(library, cwd, output)
        response = output.response
      }
      const text = JSON.stringify({ trace_id: id, slot, response, fallback: output.trace.fallback })
      await new Promise((ok, fail) => process.stdout.write(text + '\n', error => error ? fail(error) : ok()))
      journal?.enqueue(output, metadata(args, {
        emitted: slot !== 'T', bytes: Buffer.byteLength(text), session: request.session ?? args.session,
        task: request.task ?? args.task, turn: request.event_features?.turn_idx,
        correlationId: request.correlationId, fingerprint: slot === 'T' ? undefined : opaque(request.input_text),
      }))
    } catch (error) {
      if (!(error instanceof ReplayError || error instanceof SyntaxError)) throw error
      console.log(JSON.stringify({ trace_id: id, error: error instanceof ReplayError ? error.message : 'invalid_json' }))
    }
  }
}

async function main() {
  const { positionals, values: args } = parseArgs({ options, allowPositionals: true })
  const command = positionals[0]
  if (args.help || !command) return usage()
  requireValue(positionals.length === 1, 'invalid_command')
  requireValue(!args.trace || !args['no-trace'], 'conflicting_trace_flags')
  const record = args.trace === true
  if (['feedback', 'evidence', 'compare'].includes(command)) requireValue(record, 'explicit_trace_opt_in_required')
  const state = args.state ? resolve(args.state) : local
  requireValue(!args.host || ['codex', 'antigravity', 'kiro', 'claude-code', 'cli'].includes(args.host), 'invalid_host')
  if (['review', 'inspect', 'feedback', 'evidence', 'export'].includes(command)) {
    if (!existsSync(join(state, 'events.sqlite'))) {
      if (command !== 'review') throw new ReplayError('trace_not_found')
      const days = number(args.days, 7)
      requireValue(days <= 3650, 'invalid_window')
      console.log(JSON.stringify({ traces: 0, incomplete: 0, emitted: 0, feedback: [],
        delivered: { requests: 0, empty: 0, entries: 0, bytes: 0 } }))
      return
    }
    const journal = new Journal(state)
    try {
      console.log(JSON.stringify(traceCommand(journal, command, args), null, 2))
    } finally {
      journal.close()
    }
    return
  }
  if (command === 'read') {
    requireValue(existsSync(join(state, 'events.sqlite')), 'trace_not_found')
    const journal = new Journal(state)
    try {
      const id = args['trace-id']
      const history = journal.history(id)
      const library = await openLibrary(resolve(args.cwd ?? process.cwd()))
      const response = await readDelivered(library, history, args.ref, new Date().toISOString())
      await new Promise((ok, fail) => process.stdout.write(JSON.stringify(response) + '\n',
        error => error ? fail(error) : ok()))
      if (record) {
        try {
          journal.attach(id, { kind: 'read', ref: args.ref, evidence: response.headEventHash })
        } catch {
          console.error('read_receipt_not_saved')
        }
      }
    } finally {
      journal.close()
    }
    return
  }
  const run = args.run ?? process.env.EMX_RUN
  requireValue(!args.live || command === 'serve', 'invalid_live_command')
  const laboratory = !args.live && ['demo', 'serve', 'compare'].includes(command)
  if (args.capture) requireValue(laboratory && args.approved && args.task && record && !args.live,
    'capture_needs_approved_fixture')
  requireValue(laboratory || args.live || ['recall', 'advise', 'hook', 'prime'].includes(command), 'invalid_command')
  const journal = record ? new Journal(state) : null
  let cache = ':memory:'
  if (!laboratory && (command === 'prime' || args.mode !== 'rules')) {
    try {
      mkdirSync(state, { recursive: true, mode: 0o700 })
      cache = join(state, 'index.sqlite')
    } catch {
      // A read-only device can still serve from memory.
    }
  }
  const runtime = new Resident(run, { cache, timeoutMs: number(args.timeout, command === 'prime' ? 1200000 : 60000) })
  try {
    if (command === 'prime') {
      requireValue(run && cache !== ':memory:', 'prime_needs_run_and_writable_cache')
      const library = await openLibrary(resolve(args.cwd ?? process.cwd()))
      console.log(JSON.stringify(await prime(library, runtime, new Date().toISOString())))
    } else if (args.live) await serveLive(runtime, journal, args)
    else if (laboratory) await runLab(runtime, journal, command, args, run)
    else await runEngine(runtime, journal, command, args)
  } finally {
    runtime.close()
    journal?.close()
    if (journal?.dropped) console.error(JSON.stringify({ dropped_events: journal.dropped }))
  }
}

main().catch(error => {
  console.error(error instanceof ReplayError ? error.message : error.code ?? 'command_failed')
  process.exitCode = 1
})
