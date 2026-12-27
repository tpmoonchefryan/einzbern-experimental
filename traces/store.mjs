import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { local } from '../runtime/antigravity.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { referenceFields } from './reference-counts.mjs'

const validId = /^[a-zA-Z0-9_:.#-]{1,180}$/u
const refId = /^(?:user\/)?[a-zA-Z0-9_:.#-]{1,180}$/u
export const opaque = value => value ? createHash('sha256').update(String(value)).digest('hex').slice(0, 24) : null
const clean = (value, pattern = validId) => pattern.test(value) ? value : opaque(value)
const refs = values => values?.map(value => clean(value, refId))
const labels = new Set(['missed', 'stale', 'coexist', 'false_positive', 'too_late', 'noise', 'helpful', 'review'])

export function classify(note) {
  if (labels.has(note)) return note
  const matches = [
    ['missed', /漏了|漏掉|漏召回|没找到|漏用/u], ['stale', /过时|撤回|已失效/u],
    ['coexist', /共存|并存/u], ['too_late', /太晚|晚了/u], ['noise', /太吵|打扰|重复提醒/u],
    ['false_positive', /无关|误报/u], ['helpful', /省了|有用|有帮助/u],
  ].filter(([, pattern]) => pattern.test(note))
  return matches.length === 1 ? matches[0][0] : 'review'
}

function eventsFor(output, meta) {
  const { trace, result } = output
  const model = trace.model
  const events = [
    ['opportunity', {
      source: trace.source, snapshot: clean(trace.snapshot), project: opaque(trace.project),
      task_family_id: opaque(meta.task), session: opaque(meta.session), host: meta.host, turn: meta.turn,
      correlation_id: opaque(meta.correlationId), budget: trace.budget, write_kind: trace.write_kind,
      policy_version: 'emx.1', requested: trace.requested_mode, as_of: trace.as_of,
      fingerprint: meta.fingerprint, sample: meta.captured ?? false,
    }],
    ['pool', {
      coverage: trace.coverage, title_source: trace.title_source, mandatory: refs(trace.mandatory ?? output.mandatory),
      candidates: trace.pool.map(c => [clean(c.ref, refId), clean(c.revision), c.status,
        c.role ?? (c.status === 'valid' ? 'optional' : 'excluded'),
        c.successor ? clean(c.successor, refId) : null]),
      links: trace.links?.map(([ref, linked]) => [clean(ref, refId), refs(linked)]),
      unresolved: refs(trace.unresolved),
    }],
    ['decision', {
      applied: trace.applied_mode, fallback: trace.fallback, rule: refs(trace.rules?.result?.refs),
      mode: model?.mode, selection: model?.selection, bundle_id: model?.bundle_id, teacher_arm: model?.teacher_arm, index_id: model?.index_id,
      ranking: model?.ranked.map(item => [clean(item.ref, refId), item.score]),
      abstain: model?.abstain, probability: model?.probability, threshold: model?.threshold,
      abstention_disabled: model?.abstention_disabled,
      retry: model?.retry && { rank: model.retry.rank, abstain: model.retry.abstain,
        elapsed_ms: model.retry.elapsed_ms },
      selected: refs(model?.selected), confidence: refs(model?.confidence_set),
      simulated: refs(model?.result?.refs ?? model?.result?.suggestions), reason: model?.reason,
    }],
    ['pack', {
      refs: refs(result.refs ?? result.suggestions), bytes: result.bytes, head: clean(trace.output_head ?? trace.snapshot),
      items: result.decisions?.map(d => [clean(d.ref, refId), d.reason, d.bytes, d.remaining]),
    }],
  ]
  if (trace.slot === 'W') events.push(['write', { stage: 'draft', offered: refs(result.suggestions), writer: 'unknown' }])
  if (trace.slot === 'T') events.push(['trigger', {
    actual: result.action, proposed: model?.result?.action, event_count: model?.event_count, ...trace.trigger,
  }])
  events.push(['cost', { elapsed_ms: trace.elapsed_ms, inference_ms: model?.elapsed_ms,
    indexed: model?.indexed, encoded: model?.encoded, tokens: null }])
  return events
}

export class Journal {
  #queue = []
  #db
  #scheduled = false
  dropped = 0

  constructor(directory = local, capacity = 64, canWrite = () => true) {
    this.directory = directory
    this.capacity = capacity
    this.canWrite = canWrite
  }

  get db() {
    if (this.#db) return this.#db
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(this.directory, 'events.sqlite'))
    db.exec(`PRAGMA busy_timeout=250;
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY, trace_id TEXT, seq INTEGER, parent_event_id TEXT,
        at TEXT, slot TEXT, kind TEXT, payload TEXT, UNIQUE(trace_id,seq)
      );
      CREATE INDEX IF NOT EXISTS event_kind ON events(kind,at);
      CREATE TABLE IF NOT EXISTS pools (digest TEXT PRIMARY KEY, body BLOB NOT NULL);`)
    this.#db = db
    return db
  }

  // A client can finish before the asynchronous server journal flushes. Use
  // a distinct event stream and correlate by sourceTrace, never by row order.
  recordDelivery(metrics) {
    if (this.canWrite()) this.#append(randomUUID(), 'R', [['delivery', metrics]], new Date().toISOString())
  }

  recordReference(metrics) {
    if (!this.canWrite()) return
    const counts = {}
    for (const name of referenceFields) {
      const n = metrics[name]
      requireValue(Number.isSafeInteger(n) && n >= 0, 'invalid_reference_counts')
      counts[name] = n
    }
    this.#append(randomUUID(), 'R', [['reference', counts]], new Date().toISOString())
  }

  enqueue(output, meta = {}) {
    if (!this.canWrite()) return
    if (this.#queue.length >= this.capacity) {
      this.dropped++
      return
    }
    this.#queue.push({ output, meta, at: new Date().toISOString() })
    if (!this.#scheduled) {
      this.#scheduled = true
      setImmediate(() => this.flush())
    }
  }

  flush() {
    this.#scheduled = false
    if (!this.canWrite()) {
      this.#queue.length = 0
      return
    }
    for (const { output, meta, at } of this.#queue.splice(0)) {
      try {
        const rows = eventsFor(output, meta)
        if (output.trace.compact) this.#compact(rows)
        rows.push(['emit', { status: meta.emitted ? 'sent' : 'not_attempted', ack: 'unknown',
          refs: meta.emitted ? refs(output.result.refs ?? output.result.suggestions) : [],
          bytes: meta.bytes, losses: this.dropped }])
        this.#append(output.trace.trace_id, output.trace.slot, rows, at)
      } catch {
        this.dropped++
      }
    }
  }

  #compact(rows) {
    const pool = rows.find(row => row[0] === 'pool')[1]
    const decision = rows.find(row => row[0] === 'decision')[1]
    const text = JSON.stringify(pool.candidates)
    const key = createHash('sha256').update(text).digest('hex')
    if (!this.db.prepare('SELECT 1 FROM pools WHERE digest=?').get(key)) {
      this.db.prepare('INSERT OR IGNORE INTO pools VALUES (?,?)').run(key, deflateRawSync(text))
    }
    const positions = new Map(pool.candidates.map(([ref], i) => [ref, i]))
    const compact = decision.ranking.map(([ref, score]) => [positions.get(ref), score])
    decision.positions = deflateRawSync(JSON.stringify(compact), { level: 1 }).toString('base64')
    delete decision.ranking
    pool.digest = key
    delete pool.candidates
  }

  #append(id, slot, rows, at) {
    requireValue(validId.test(id), 'invalid_trace_id')
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const tail = db.prepare('SELECT seq,event_id FROM events WHERE trace_id=? ORDER BY seq DESC LIMIT 1').get(id)
      requireValue(!slot || !tail, 'duplicate_trace')
      requireValue(slot || tail, 'unknown_trace')
      let seq = tail?.seq ?? 0
      let parent = tail?.event_id ?? null
      const insert = db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?)')
      for (const [kind, payload] of rows) {
        const eventId = randomUUID()
        insert.run(eventId, id, ++seq, parent, at, slot, kind, JSON.stringify(payload))
        parent = eventId
      }
      requireValue(this.canWrite(), 'telemetry_disabled')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  history(id) {
    const rows = this.db.prepare('SELECT * FROM events WHERE trace_id=? ORDER BY seq').all(id)
    requireValue(rows.length > 0, 'unknown_trace')
    const history = rows.map((row, i) => {
      requireValue(row.seq === i + 1 && row.parent_event_id === (rows[i - 1]?.event_id ?? null), 'event_gap')
      return { ...row, schema: 'emx.trace.v1', slot: rows[0].slot, payload: JSON.parse(row.payload) }
    })
    const pool = history.find(row => row.kind === 'pool')?.payload
    if (pool?.digest) {
      const text = inflateRawSync(this.db.prepare('SELECT body FROM pools WHERE digest=?').get(pool.digest).body)
      requireValue(createHash('sha256').update(text).digest('hex') === pool.digest, 'invalid_pool')
      pool.candidates = JSON.parse(text)
      for (const entry of pool.candidates) if (pool.mandatory?.includes(entry[0])) entry[3] = 'mandatory'
      const decision = history.find(row => row.kind === 'decision').payload
      decision.ranking = JSON.parse(inflateRawSync(Buffer.from(decision.positions, 'base64')))
        .map(([i, score]) => [pool.candidates[i][0], score])
      delete decision.positions
    }
    return history
  }

  attach(id, { kind = 'feedback', note, ref, session, evidence }) {
    requireValue(['feedback', 'ack', 'read', 'action', 'write', 'outcome'].includes(kind), 'invalid_evidence')
    requireValue(!ref || refId.test(ref), 'invalid_ref')
    if (!id) {
      requireValue(session, 'missing_trace_id')
      const matches = this.db.prepare(`SELECT trace_id FROM events WHERE kind='opportunity'
        AND json_extract(payload,'$.session')=? ORDER BY at DESC LIMIT 2`).all(opaque(session))
      if (matches.length !== 1) return { state: 'pending', reason: 'ambiguous_trace', candidates: matches.map(r => r.trace_id) }
      id = matches[0].trace_id
    }
    const history = this.history(id)
    let payload
    if (kind === 'feedback') {
      requireValue(typeof note === 'string' && note.trim(), 'missing_feedback')
      payload = { label: classify(note), ref, source: 'owner', training: 'unreviewed' }
    } else {
      requireValue(evidence && validId.test(evidence), 'missing_evidence')
      if (kind === 'ack') {
        const sent = history.find(e => e.kind === 'emit')?.payload
        requireValue(sent?.status === 'sent' && (!ref || sent.refs.includes(ref)), 'not_emitted')
      }
      if (kind === 'write') requireValue(history[0].slot === 'W', 'not_a_write')
      if (kind === 'action' || kind === 'read') requireValue(ref, 'missing_ref')
      payload = { ref, evidence: opaque(evidence), source: 'external_receipt' }
    }
    this.#append(id, null, [[kind, payload]], new Date().toISOString())
    return { trace_id: id, kind, ...payload }
  }

  review(days = 7) {
    requireValue(Number.isSafeInteger(days) && days > 0 && days <= 3650, 'invalid_window')
    const from = new Date(Date.now() - days * 86400000).toISOString()
    const rows = this.db.prepare(`SELECT trace_id,kind,payload FROM events WHERE at>=?
      AND kind IN ('opportunity','decision','emit','ack','action','feedback','read','cost') ORDER BY at,seq`).all(from)
    const { cliWrite, hookResult, withheld, ...delivered } = this.db.prepare(`SELECT
      count(*) AS requests, coalesce(sum(json_extract(payload,'$.empty')),0) AS empty,
      coalesce(sum(json_extract(payload,'$.deliveredCount')),0) AS entries,
      coalesce(sum(json_extract(payload,'$.deliveredBytes')),0) AS bytes,
      count(*) FILTER (WHERE json_extract(payload,'$.deliveryPoint') = 'cli_write') AS cliWrite,
      count(*) FILTER (WHERE json_extract(payload,'$.deliveryPoint') = 'hook_result') AS hookResult,
      count(*) FILTER (WHERE json_extract(payload,'$.overBudget') = 1) AS withheld
      FROM events WHERE at>=? AND kind='delivery'`).get(from)
    const deliveryDetail = { cliWrite, hookResult, unknown:delivered.requests - cliWrite - hookResult, withheld }
    const columns = referenceFields.map(key => `coalesce(sum(json_extract(payload,'$.${key}')),0) AS "${key}"`)
    const references = this.db.prepare(`SELECT count(*) AS responses, ${columns.join(', ')}
      FROM events WHERE at>=? AND kind='reference'`).get(from)
    const tasks = new Map()
    const feedback = []
    for (const row of rows) {
      const data = JSON.parse(row.payload)
      if (row.kind === 'feedback') feedback.push({ trace_id: row.trace_id, ...data })
      if (!tasks.has(row.trace_id)) tasks.set(row.trace_id, {})
      tasks.get(row.trace_id)[row.kind] = data
    }
    const complete = [...tasks.values()].filter(t => t.opportunity && t.decision && t.emit)
    const times = complete.map(t => t.cost?.elapsed_ms).filter(Number.isFinite).sort((a, b) => a - b)
    const percentile = p => times[Math.ceil(p * times.length) - 1] ?? null
    return { from, delivered, deliveryDetail, references: { ...references },
      traces: complete.length, incomplete: tasks.size - complete.length,
      emitted: complete.filter(t => t.emit.status === 'sent').length, ack_unknown: complete.filter(t => !t.ack).length,
      read_evidence: complete.filter(t => t.read).length, action_evidence: complete.filter(t => t.action).length,
      fallback: complete.filter(t => t.decision.fallback).length, disagreements: complete.filter(t =>
        t.decision.simulated && t.decision.rule && JSON.stringify(t.decision.simulated) !== JSON.stringify(t.decision.rule)).length,
      p50_ms: percentile(0.5), p95_ms: percentile(0.95), feedback }
  }

  close() {
    this.flush()
    this.#db?.close()
    this.#db = undefined
  }
}
