// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto'
import { requireValue } from '../runtime/contract.mjs'
import { safeReason } from './recovery.mjs'

const signals = new Set(['result', 'error', 'correction', 'success', 'verified'])
const searchBudgetMs = 6500
const maxAttempts = 4
const silent = (reason, attempted = false) => ({ action: 'silent', reason, attempted })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const normalized = value => value.normalize('NFKC').toLowerCase()
const identifier = value => typeof value === 'string' && value.length <= 256 && value.isWellFormed() &&
  /^[^\s\p{Cc}]+$/u.test(value)

function clean(text) {
  requireValue(typeof text === 'string' && text.length <= 4096 && text.isWellFormed() && !text.includes('\0'),
    'invalid_event')
  return text.replace(/\s+/gu, ' ').trim()
}

export function recheckQuery(topic, text, clue = text) {
  return [...new Set([topic, text, clue].map(clean).filter(Boolean))].join('\n')
}

function newTask(task, topic = '') {
  return { task, topic, evidence: new Set(), delivered: new Set(), attempts: 0 }
}

function alreadyShown(event) {
  return event.type === 'recall' || event.source === 'recheck' || event.source === 'recall' ||
    event.has_recall_output === true || event.already_shown_count > 0
}

// Replay the host's declared history without performing past searches again.
// A task change drops every earlier clue, including potentially stale corrections.
function advance(state, event) {
  const { turn, task, type, id } = event
  requireValue(Number.isSafeInteger(turn) && turn > 0 && (task === undefined || identifier(task)) &&
    (id === undefined || identifier(id)), 'invalid_event')
  if (turn <= state.turn) return silent('already_seen')
  const text = clean(event.text ?? '')
  const evidence = type === 'followup' && event.evidence ? event.evidence : event
  if (evidence !== event) {
    requireValue(signals.has(evidence.type) && (evidence.session === undefined || evidence.session === event.session) &&
      (evidence.host === undefined || evidence.host === event.host) &&
      (evidence.task === undefined || evidence.task === (task ?? state.task)), 'invalid_event')
  } else {
    requireValue(signals.has(type) || ['topic', 'followup', 'recall'].includes(type), 'invalid_event')
  }
  const clue = evidence === event ? text : clean(evidence.text)
  state.turn = turn
  const changed = task !== undefined && state.task !== undefined && task !== state.task
  if (changed || type === 'topic' && normalized(text) !== normalized(state.topic)) {
    state.pending?.abort('superseded')
    Object.assign(state, newTask(task, type === 'topic' ? text : ''))
  }
  if (task !== undefined) state.task = task
  if (type === 'topic') return silent('topic_updated')
  if (alreadyShown(event) || alreadyShown(evidence)) return silent('already_shown')
  if (!signals.has(evidence.type) || !/[\p{L}\p{N}]/u.test(clue)) return silent('no_new_evidence')
  const signal = digest(normalized(clue))
  if (state.evidence.has(signal) || id && state.evidence.has('id:' + id)) return silent('already_seen')
  state.pending?.abort('superseded')
  if (state.attempts >= maxAttempts) return silent('task_limit')
  state.attempts++
  state.evidence.add(signal)
  if (id) state.evidence.add('id:' + id)
  const query = recheckQuery(state.topic, text, clue)
  return { query, evidence: evidence.type }
}

function validCandidates(result) {
  return typeof result?.headEventHash === 'string' && result.headEventHash.length > 0 &&
    Array.isArray(result.context) && result.context.length <= 64 &&
    result.context.every(line => typeof line === 'string' && line.trim()) &&
    result.governanceReview?.reasonCode !== 'GOVERNANCE_INCOMPLETE'
}

async function lookup(state, plan, search, timeoutMs) {
  const controller = new AbortController()
  state.pending = controller
  const { signal } = controller
  const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  const end = performance.now() + timeoutMs
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
  try {
    const recall = await Promise.race([search({ query: plan.query, signal }), aborted])
    if (!signal.aborted && performance.now() >= end) controller.abort('timeout')
    if (signal.aborted) return silent(signal.reason, true)
    if (!validCandidates(recall)) return silent('invalid_recall', true)
    if (recall.withheld !== undefined) {
      const reason = safeReason({ message: recall.withheld })
      return silent(reason === 'unknown' ? 'withheld' : reason, true)
    }
    if (!recall.context.length) return silent('no_hits', true)
    // Reordered hits or a union of previously seen results should stay quiet.
    // When any row is new, keep the complete set, including required links.
    const keys = recall.context.map((line, index) =>
      digest([recall.workspaceId, recall.headEventHash, recall.references?.[index]?.revision, line]))
    if (keys.every(key => state.delivered.has(key))) return silent('already_shown', true)
    for (const key of keys) state.delivered.add(key)
    // Never infer adoption, authority or an action from a candidate hit.
    return { action: 'recall', reason: 'new_evidence', attempted: true, evidence: plan.evidence,
      advisory: true, deliveryKey: keys.join('.'), recall }
  } catch (error) {
    if (signal.aborted) return silent(signal.reason, true)
    const reason = safeReason(error)
    if (['service_deadline', 'index_deadline', 'inference_timeout'].includes(reason)) return silent('timeout', true)
    return silent(reason === 'unknown' ? 'search_failed' : reason, true)
  } finally {
    clearTimeout(timer)
    if (state.pending === controller) delete state.pending
  }
}

// One instance per bound library. Keep only the current topic and bounded
// fingerprints in host memory. No event text is written to the trace store.
export function createRechecker({ search, timeoutMs = searchBudgetMs }) {
  requireValue(typeof search === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 &&
    timeoutMs <= searchBudgetMs, 'invalid_request')
  const sessions = new Map()
  return async function check(event) {
    const { session, host = 'cli' } = event ?? {}
    requireValue(identifier(session) && identifier(host), 'missing_session')
    const key = JSON.stringify([host, session])
    const state = sessions.get(key) ?? newTask()
    if (event.type === 'end') {
      if (event.turn !== undefined && event.turn <= state.turn) return silent('already_seen')
      state.pending?.abort('superseded')
      sessions.delete(key)
      return silent('session_ended')
    }
    const plan = advance(state, { ...event, host })
    sessions.delete(key)
    if (sessions.size >= 128) {
      const oldest = sessions.keys().next().value
      sessions.get(oldest).pending?.abort('superseded')
      sessions.delete(oldest)
    }
    sessions.set(key, state)
    return plan.query ? lookup(state, plan, search, timeoutMs) : plan
  }
}

// The installed CLI does not persist sessions. It accepts one host's bounded
// window and uses only the final event to request a fresh, scoped R response.
export async function recheckEvents(input, hosted) {
  const { session, host = 'cli', events } = input ?? {}
  requireValue(identifier(session) && identifier(host), 'missing_session')
  requireValue(Array.isArray(events) && events.length > 0 && events.length <= 64, 'invalid_events')
  const state = newTask()
  let plan
  for (const [index, event] of events.entries()) {
    requireValue(event && (event.host === undefined || event.host === host) &&
      (event.session === undefined || event.session === session), 'scope_mismatch')
    const turn = event.turn === undefined ? (state.turn ?? 0) + 1 : event.turn
    plan = advance(state, { ...event, host, session, turn })
    if (plan.query && index < events.length - 1 && event.deliveryKey !== undefined) {
      requireValue(typeof event.deliveryKey === 'string', 'invalid_event')
      const keys = event.deliveryKey.split('.')
      requireValue(keys.length <= 64 && keys.every(key => /^[a-f0-9]{64}$/u.test(key)), 'invalid_event')
      for (const key of keys) state.delivered.add(key)
    }
  }
  if (!plan.query) return plan
  return lookup(state, plan, async request => {
    const { response, diagnostic } = await hosted(request)
    requireValue(validCandidates(response) && response.schemaVersion === 'tcrn.recall-candidates.v1' &&
      diagnostic?.slot === 'R' && diagnostic.head === response.headEventHash &&
      ['model', 'native', 'rules-pinned'].includes(diagnostic.route) &&
      Number.isSafeInteger(response.perPromptBytes) && response.perPromptBytes > 0 &&
      Buffer.byteLength(response.context.join('\n')) <= response.perPromptBytes, 'invalid_recall')
    return response
  }, searchBudgetMs)
}
