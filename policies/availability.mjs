// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto'
import { deliver } from '../engine/delivery.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { indexKeys, indexStage, indexCause } from '../runtime/index-evidence.mjs'
import { forAdvice } from './resident.mjs'

// Only a one-batch R generation may wait through one SQLite busy timeout.
// Longer builds continue in the background without slowing down fallback.
export function indexWait(slot, size, followIndex) {
  if (slot === 'W') return 3000
  return followIndex === true && Number.isSafeInteger(size) && size > 0 && size <= 24 ? 2650 : 500
}

// Work is shared only by requests for the exact same validated projection.
// The first requester can leave without terminating the background indexer.
export function createIndex(generation, run) {
  const jobs = new Map()
  const state = () => Object.fromEntries(indexKeys.map(k => [k, jobs.get(k)?.state ?? 'cold']))
  const failed = field => Object.fromEntries([...jobs].filter(([, job]) => job.state === 'failed')
    .map(([name, job]) => [name, job[field]]))
  function start(key, refresh = false) {
    requireValue(indexKeys.includes(key), 'invalid_index')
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
      job.reason = indexCause(error?.message)
      job.stage = job.reason === 'snapshot_changed' ? 'generation' : indexStage(error?.indexStage)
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
  return { start, state, failures: () => failed('reason'), stages: () => failed('stage'), wait }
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
