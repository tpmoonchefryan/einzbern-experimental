import { randomUUID } from 'node:crypto'
import { deliver } from '../engine/delivery.mjs'
import { requireValue } from '../runtime/contract.mjs'
import { selectedRefs } from './replay.mjs'
import { assist } from './focus.mjs'

const advicePools = new WeakMap()
export function forAdvice(generation, kind) {
  requireValue(kind === 'minutes' || kind === 'card', 'invalid_write_kind')
  if (!advicePools.has(generation)) advicePools.set(generation, new Map())
  const pools = advicePools.get(generation)
  if (!pools.has(kind)) {
    pools.set(kind, Object.freeze(generation.eligible.filter(c => c.kind === kind && c.scope !== 'user')))
  }
  return pools.get(kind)
}

// Only this function turns ranked references into text. A native fallback gets
// the original request, never a partially validated experimental response.
export async function decide(generation, runtime, req, start = performance.now()) {
  const { slot, query, kind, at, limit } = req
  const { header, projectId, workspaceId, coverage } = generation
  requireValue(slot === 'R' || slot === 'W', 'invalid_slot')
  requireValue(generation.valid(), 'snapshot_changed')
  const read = slot === 'R'
  const hard = read ? generation.constraints(query) : { pins: [], links: new Map(), unresolved: [] }
  requireValue(!hard.unresolved.length, 'unresolved_successor')
  requireValue(!read || hard.pins.length <= limit, 'mandatory_exceeds_limit')
  const pool = read ? generation.eligible : forAdvice(generation, kind)
  const id = randomUUID()
  const scope = workspaceId + '/' + projectId
  const prediction = await runtime.projected(slot, scope, pool, query, at, id, hard.pins)
  const n = read ? Math.max(0, Math.min(limit, Math.max(3, hard.pins.length)) - hard.pins.length) : 3
  const mode = read ? runtime.readPolicy ?? 'lora' : 'lora'
  const ranked = n === 0 ? [] : selectedRefs(prediction, { selection: 'ranked', limit: n })
  const { chosen, focus } = mode === 'assisted'
    ? assist(pool, query, ranked, ref => prediction.ranked.some(item => item.ref === ref))
    : { chosen: ranked }
  let response
  let result
  if (read) {
    const packed = deliver(generation.hits, hard, chosen, header.perPromptBytes,
      mode === 'assisted' ? limit : Infinity)
    requireValue(packed.refs.length <= limit, 'mandatory_exceeds_limit')
    const { context, ...rest } = packed
    result = rest
    response = { ...header, context, reasonCode: context.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT' }
  } else {
    result = { suggestions: chosen }
    response = { ...result, headEventHash: header.headEventHash, governanceReview: header.governanceReview }
  }
  const model = { ...prediction, selected: chosen, mode, selection: focus ?? 'ranked', result,
    reason: prediction.reason_code, teacher_arm: 'unknown', probability: prediction.abstain_probability }
  requireValue(generation.valid(), 'snapshot_changed')
  const trace = {
    trace_id: id, slot, project: projectId, source: 'engine', snapshot: header.headEventHash,
    requested_mode: mode, applied_mode: mode, as_of: at, write_kind: read ? undefined : kind,
    budget: header.perPromptBytes, coverage, model, mandatory: hard.pins,
    links: [...hard.links], pool: read ? generation.pool : pool,
    elapsed_ms: performance.now() - start, compact: true, fallback: null,
  }
  return { result, response, trace }
}
