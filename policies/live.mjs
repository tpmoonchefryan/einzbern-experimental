import { randomUUID } from 'node:crypto'
import { snapshot, recheck, verifyReview } from '../engine/library.mjs'
import { candidateHits, constraints, deliver, nativeRefs } from '../engine/delivery.mjs'
import { modelInput, ReplayError, requireValue, validatePrediction } from '../runtime/contract.mjs'
import { selectedRefs } from './replay.mjs'
import { draftSuggestions, minuteSuggestions } from './advice.mjs'
import { recallIndex } from '../engine/global-recall.mjs'

function baseline(slot, native) {
  if (slot === 'W') return { suggestions: [] }
  return { refs: nativeRefs(native), bytes: Buffer.byteLength(native.context.join('\n')) }
}

function envelope(slot, native, result, context) {
  if (slot === 'W') return { ...result, headEventHash: native.headEventHash,
    governanceReview: native.governanceReview }
  if (!context) return native
  return { ...native, context, references: result.references, recallCounts: result.recallCounts,
    reasonCode: context.length ? 'RECALL_READY' : 'RECALL_NO_STRONG_HIT' }
}

function writeCandidates(candidates, kind, coverage) {
  requireValue(['minutes', 'card'].includes(kind), 'invalid_write_kind')
  if (kind === 'card') requireValue(coverage.project === 'KNOWLEDGE_LIST_READY', 'project_cards_unavailable')
  return candidates.filter(c => c.kind === kind && c.scope !== 'user')
}

function candidateTrace(c, pins) {
  let role = c.status === 'valid' ? 'optional' : 'excluded'
  if (pins.has(c.ref)) role = 'mandatory'
  return { ref: c.ref, revision: c.revision, status: c.status, role, successor: c.successor ?? undefined }
}

// R and W share a verified library snapshot. Neither accepts fixture guards or write flags.
export async function live(library, runtime, options) {
  const { query, at, slot = 'R', mode = 'rules', kind = 'minutes', selection = 'confidence', limit = 8,
    version, shadowMode = 'lora', traceId = randomUUID() } = options
  requireValue(['R', 'W'].includes(slot) && typeof query === 'string' && query.trim(), 'invalid_request')
  requireValue(['rules', 'shadow', 'frozen', 'lora', 'hybrid'].includes(mode), 'invalid_mode')
  const start = performance.now()
  // A draft must not appear in engine command arguments or in the native recall log.
  const prompt = slot === 'R' ? query : 'EMX-W-scope-check'
  const flags = options.limit === undefined ? [] : ['--limit', String(limit)]
  let native = await library.native(prompt, at, flags)
  const trace = {
    schema: 'emx.trace.v1', trace_id: traceId, slot, as_of: at, source: 'engine',
    snapshot: native.headEventHash, project: library.projectId, requested_mode: mode, applied_mode: 'rules',
    budget: native.perPromptBytes, coverage: 'native_only', rules: { result: baseline(slot, native) },
    pool: [], model: null, fallback: null, emit: 'not_attempted', ack: 'unknown', adoption: 'unknown',
    write_kind: slot === 'W' ? kind : undefined,
  }
  function finish(result = baseline(slot, native), context) {
    trace.elapsed_ms = performance.now() - start
    trace.output_head = native.headEventHash
    return { response: envelope(slot, native, result, context), trace, result }
  }
  if (mode === 'rules') {
    await verifyReview(library, native, at)
    return finish()
  }
  let before
  let proposed
  let lines
  try {
    before = await snapshot(library, native, at, options.cache)
    trace.coverage = before.coverage
    const candidates = slot === 'R' ? before.candidates : writeCandidates(before.candidates, kind, before.coverage)
    trace.coverage = { ...before.coverage, considered: candidates.length,
      eligible_for_slot: candidates.filter(c => c.status === 'valid').length }
    const protectedItems = slot === 'R' ? constraints(candidates, query, nativeRefs(native)) :
      { pins: [], links: new Map(), named: [], unresolved: [] }
    const pins = new Set(protectedItems.pins)
    trace.pool = candidates.map(c => candidateTrace(c, pins))
    trace.links = [...protectedItems.links]
    trace.mandatory = [...pins]
    trace.unresolved = protectedItems.unresolved
    const optional = candidates.filter(c => c.status === 'valid' && !pins.has(c.ref))
    const request = modelInput({ trace_id: traceId, slot, as_of: at, input_text: query, candidates: optional })
    const decision = mode === 'shadow' ? shadowMode : mode
    const model = runtime.model(slot, decision, { version, scope: library.workspaceId + '/' + library.projectId })
    const predicted = validatePrediction(request, await model.infer(request), model.bundle_id)
    let selected = slot === 'W' ? selectedRefs(predicted, { limit: 3, selection: 'ranked' }) :
      selectedRefs(predicted, { selection, limit }).slice(0, Math.max(0, limit - pins.size))
    if (slot === 'W' && kind === 'minutes') selected = minuteSuggestions(optional, query, selected, predicted)
    trace.model = {
      bundle_id: model.bundle_id, teacher_arm: 'unknown', reason: predicted.reason_code,
      mode: decision, selected, selection: slot === 'R' ? selection : 'ranked',
      confidence_set: predicted.conformal_selected_refs ?? null,
      ranked: predicted.ranked.map(({ ref, revision, score }) => ({ ref, revision, score })),
      index_id: predicted.index_id, encoded: predicted.encoded, indexed: predicted.indexed,
      elapsed_ms: predicted.elapsed_ms, abstain: predicted.abstain,
      threshold: predicted.threshold, probability: predicted.abstain_probability,
      abstention_disabled: predicted.abstention_disabled,
    }
    if (slot === 'R') {
      requireValue(!protectedItems.unresolved.length, 'unresolved_successor')
      const selection = protectedItems.named.length && !pins.size ? [] : selected
      const output = deliver(candidateHits(candidates), protectedItems, selection, native.perPromptBytes, limit)
      lines = output.context
      proposed = { refs: output.refs, bytes: output.bytes, decisions: output.decisions,
        references: recallIndex(before).references(output.refs),
        recallCounts: { registered: candidates.length, eligible: optional.length + pins.size,
          ranked: predicted.ranked.length, mandatory: pins.size, delivered: output.refs.length } }
    } else {
      proposed = draftSuggestions(optional, query, selected)
    }
    trace.model.result = proposed
  } catch (error) {
    if (!(error instanceof ReplayError)) throw error
    trace.fallback = error.message
  }
  // Never send an old result after a slow model call. Failures in the final authority check propagate.
  if (before) {
    const check = await recheck(library, before, prompt, at, flags)
    native = check.current
    if (check.changed) trace.fallback = 'snapshot_changed'
  } else {
    native = await library.native(prompt, at, flags)
    await verifyReview(library, native, at)
  }
  if (trace.fallback || mode === 'shadow') return finish()
  trace.applied_mode = mode
  return finish(proposed, lines)
}
