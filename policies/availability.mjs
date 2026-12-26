// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto'
import { deliver } from '../engine/delivery.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { forAdvice } from './resident.mjs'

// Preserve evidence of actual storage failures without returning paths or
// driver messages. Unknown failures may never be treated as a lock conflict.
const known = new Set(['index_busy', 'index_corrupt', 'index_storage', 'snapshot_changed',
  'worker_failure', 'runtime_io_error', 'runtime_unavailable', 'inference_timeout'])

// Work is shared only by requests for the exact same validated projection.
// The first requester can leave without terminating the background indexer.
export function createIndex(generation, run) {
  const jobs = new Map()
  const state = () => Object.fromEntries(['R', 'minutes', 'card'].map(k => [k, jobs.get(k)?.state ?? 'cold']))
  const failures = () => Object.fromEntries([...jobs].filter(([, job]) => job.state === 'failed')
    .map(([name, job]) => [name, job.reason]))
  function start(key, refresh = false) {
    requireValue(['R', 'minutes', 'card'].includes(key), 'invalid_index')
    const prior = jobs.get(key)
    if (prior && prior.state !== 'failed' && !(refresh && prior.state === 'ready')) return prior.promise
    const job = { state: 'building' }
    jobs.set(key, job)
    job.promise = Promise.resolve().then(async () => {
      requireValue(generation.valid(), 'snapshot_changed')
      const pool = key === 'R' ? generation.eligible : forAdvice(generation, key)
      if (pool.length) await run(key === 'R' ? 'R' : 'W', pool, randomUUID(), key)
      requireValue(generation.valid(), 'snapshot_changed')
      job.state = 'ready'
    }).catch(error => {
      job.state = 'failed'
      job.reason = known.has(error?.message) ? error.message : 'index_failed'
      throw error
    })
    return job.promise
  }
  async function wait(key, ms) {
    let timer
    try {
      return await Promise.race([start(key).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) })])
    } finally { clearTimeout(timer) }
  }
  return { start, state, failures, wait }
}

// A deterministic, head-bound rescue for explicit IDs. Never merge two heads,
// issue a stale clause, truncate required pins or approve a model suggestion.
export function pinnedResponse(generation, request) {
  requireValue(generation.valid(), 'snapshot_changed')
  if (request.host !== 'cli' && generation.header.governanceReview.references.length) return
  const hard = generation.constraints(request.query)
  if (!hard.pins.length && !hard.named.length) return
  let context = []
  if (!hard.unresolved.length && hard.pins.length <= (request.limit ?? 8)) {
    try { context = deliver(generation.hits, hard, [], generation.header.perPromptBytes).context }
    catch (err) { if (err.message !== 'mandatory_over_budget') throw err }
  }
  requireValue(generation.valid(), 'snapshot_changed')
  return { ...generation.header, context, reasonCode: context.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT' }
}
