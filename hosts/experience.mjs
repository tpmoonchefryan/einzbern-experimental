// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto'
import { validateAdvice, validateSuggestions } from './advisory.mjs'
import { requireValue } from '../runtime/contract.mjs'

const types = new Set(['topic', 'correction', 'error', 'success', 'verified', 'result', 'followup', 'inference'])
const text = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.trim()
const line = value => value.trim().replace(/[\r\n]+/gu, ' ')
const silent = reason => ({ status: 'silent', reason })

// Keep only the observations explicitly supplied by the host. Tool envelopes,
// session metadata and assumptions must not become card text or model input.
function observation(raw) {
  if (!types.has(raw?.type) || !text(raw.id) || /\s/u.test(raw.id) || !text(raw.text)) return
  const event = { id: raw.id, type: raw.type, text: raw.text }
  if (raw.task !== undefined || ['error', 'success', 'verified'].includes(raw.type)) {
    if (!text(raw.task)) return
    event.task = raw.task.trim()
  }
  if (raw.type === 'success' || raw.type === 'verified') {
    if (!text(raw.method) || /[\r\n]/u.test(raw.method)) return
    event.method = raw.method
  }
  return event
}

function latestTopic(events) {
  const ids = new Map()
  const current = []
  let task
  for (const raw of events) {
    const event = observation(raw)
    if (!event) return
    const value = JSON.stringify(event)
    if (ids.has(event.id)) {
      if (ids.get(event.id) !== value) return
      continue
    }
    ids.set(event.id, value)
    if (event.type === 'topic' || event.task && task && event.task !== task) {
      current.length = 0
      task = event.task
    }
    task ??= event.task
    current.push(event)
  }
  return current
}

function incident(events) {
  let failure, proposal
  const corrections = new Map()
  for (const event of events) {
    if (event.type === 'correction') {
      // One new correction already calls the last conclusion into question.
      // Do not reissue it while waiting for more evidence.
      if (!corrections.size) proposal = undefined
      corrections.set(line(event.text).replace(/\s+/gu, ' '), event)
      if (corrections.size >= 2) proposal = { reason: 'corrections', sources: [...corrections.values()] }
      continue
    }
    corrections.clear()
    if (event.type === 'error') {
      failure = event
      proposal = undefined
    } else if (event.type === 'success' || event.type === 'verified') {
      if (failure && failure.task === event.task) {
        proposal = { reason: 'recovery', sources: [failure, event] }
        failure = undefined
      } else if (!failure && event.type === 'verified') {
        proposal = { reason: 'verified_method', sources: [event] }
      }
    } else if (event.type === 'inference' && proposal) {
      proposal.sources.push(event)
    }
  }
  if (failure) return silent('unresolved_failure')
  return proposal ?? silent('insufficient_evidence')
}

export function experienceDraft(input) {
  const { events, rejected = [], seen = [] } = input ?? {}
  requireValue(Array.isArray(events) && [rejected, seen].every(keys =>
    Array.isArray(keys) && keys.every(text)), 'invalid_experience')
  const current = latestTopic(events)
  if (!current) return silent('invalid_evidence')
  const [topic, ...observations] = current
  if (topic?.type !== 'topic') return silent('missing_topic')
  const proposal = incident(observations)
  if (!proposal.sources) return proposal
  const { sources, reason } = proposal
  const observed = sources.filter(event => event.type !== 'inference')
  const facts = observed.flatMap(event => event.method ? [event.method, event.text] : [event.text])
  const inferences = sources.filter(event => event.type === 'inference').map(event => event.text)
  const subject = line(topic.text)
  const content = observed.filter(event => event.type !== 'error')
    .flatMap(event => event.method ? [line(event.method), line(event.text)] : [line(event.text)])
  const body = [...new Set(content)].join('\n')
  // Stable across delivery retries, even when the host assigns new event IDs.
  const key = createHash('sha256').update(JSON.stringify([subject, body])).digest('hex')
  if (rejected.includes(key)) return silent('rejected')
  if (seen.includes(key)) return silent('already_seen')
  return { status: 'candidate', reason, draft: { key, subject, body, evidence: [topic, ...sources], facts, inferences } }
}

// A relation can withhold or narrow a proposal. It cannot authorize an
// update, resolve a conflict or supersede any record.
export function applyExperienceAdvice(candidate, advice) {
  const { draft, reason } = candidate
  const lines = draft.body.split('\n')
  validateSuggestions(advice, lines.length + 1)
  requireValue(text(advice.headEventHash) && !advice.fallback &&
    advice.governanceReview?.reasonCode !== 'GOVERNANCE_INCOMPLETE' &&
    advice.suggestions.every(ref => ref.startsWith('knowledge:')), 'invalid_advice')
  const relations = advice.relations ?? []
  if (relations.some(item => item.relation === 'conflict'))
    return { status: 'deferred', reason: 'conflict', advice }
  if (relations.some(item => item.relation === 'duplicate')) return { ...silent('duplicate'), advice }
  const matches = relations.filter(item => item.relation === 'supplement')
  if (matches.length > 1) return { status: 'deferred', reason: 'ambiguous_supplement', advice }
  if (matches.length === 1) {
    const [match] = matches
    const covered = new Set(match.coveredLines)
    const body = lines.filter((_, i) => !covered.has(i + 1)).join('\n')
    if (!body) return { ...silent('duplicate'), advice }
    return { status: 'draft', reason, draft: { ...draft, body, supplements: match.ref }, advice }
  }
  return { status: 'draft', reason, draft, advice }
}

export async function reviewExperience(input, adviseCard) {
  const candidate = experienceDraft(input)
  if (candidate.status !== 'candidate') return candidate
  const { subject, body } = candidate.draft
  const { response, diagnostic } = validateAdvice(await adviseCard(subject + '\n' + body))
  const result = diagnostic.route === 'deferred'
    ? { status: 'deferred', reason: response.fallback, advice: response }
    : applyExperienceAdvice(candidate, response)
  return process.env.EMX_DIAGNOSTIC === '1' ? { ...result, diagnostic } : result
}
