import { performance } from 'node:perf_hooks'
import { recallPool, pack } from '../engine/recall.mjs'
import { modelInput, ReplayError, requireValue, validatePrediction } from '../runtime/contract.mjs'

function splitPool(row) {
  const { guard, candidates } = row
  // No live governance provider is installed. The replay caller must supply a checked fixture snapshot.
  requireValue(guard?.review === 'fixture-cleared' && typeof guard.snapshot === 'string' &&
    guard.snapshot.length > 0 && Array.isArray(guard.mandatory), 'unresolved_review')
  const required = new Set()
  const byId = new Map(candidates.map(candidate => [candidate.ref, candidate]))
  for (const pin of guard.mandatory) {
    const candidate = byId.get(pin?.ref)
    requireValue(candidate?.status === 'valid' && candidate.revision === pin.revision &&
      !required.has(pin.ref), 'unresolved_mandatory')
    required.add(pin.ref)
  }
  for (const candidate of candidates) {
    requireValue((candidate.title === undefined || typeof candidate.title === 'string') &&
      (candidate.key === undefined || typeof candidate.key === 'string'), 'invalid_metadata')
  }
  const pool = candidates.map(({ ref, revision, status }) => {
    let role = status === 'valid' ? 'optional' : 'excluded'
    if (required.has(ref)) role = 'mandatory'
    return { ref, revision, status, role }
  })
  const optional = candidates.filter(item => item.status === 'valid' && !required.has(item.ref))
  return { mandatory: [...required], optional, pool }
}

export function selectedRefs(prediction, { selection = 'confidence', limit = 8 } = {}) {
  requireValue(['ranked', 'confidence'].includes(selection) && Number.isSafeInteger(limit) && limit > 0, 'invalid_selection')
  if (prediction.abstain) return []
  const ranked = prediction.ranked.map(item => item.ref)
  const allowed = selection === 'confidence' ? prediction.conformal_selected_refs : undefined
  return (allowed ? ranked.filter(ref => allowed.includes(ref)) : ranked).slice(0, limit)
}

function projection(slot, prediction, hits, budget, prefix, options) {
  if (slot === 'T') return { action: prediction.action }
  if (slot === 'W') return { suggestions: selectedRefs(prediction, { selection: 'ranked', limit: 3 }) }
  // An explicitly empty confidence set remains empty. Discard all caller-supplied packing hints.
  const selected = selectedRefs(prediction, options)
  return pack(hits, selected, budget, prefix)
}

export async function replay(row, { mode = 'rules', budget = 1600, prefix = '', model, selection, limit } = {}) {
  const start = performance.now()
  const request = modelInput(row)
  const { slot } = request
  requireValue(['rules', 'shadow', 'hybrid', 'lora', 'frozen'].includes(mode), 'invalid_mode')
  requireValue(slot !== 'T' || ['rules', 'shadow'].includes(mode), 'timing_is_shadow_only')
  const { mandatory, optional, pool } = splitPool(row)
  const baseline = slot === 'R' ? recallPool(optional, row.input_text) :
    { rules: [], reason: 'no_advice', hits: new Map() }
  const control = projection(slot, {
    ranked: baseline.rules, abstain: baseline.rules.length === 0, action: 'silent',
  }, baseline.hits, budget, prefix)
  let result = control
  const trace = {
    schema: 'emx.trace.v1', trace_id: row.trace_id, slot, as_of: row.as_of,
    source: 'fixture', snapshot: row.guard.snapshot, coverage: 'supplied_pool_only', mandatory,
    requested_mode: mode, applied_mode: 'rules', fallback: null, pool,
    budget: slot === 'R' ? budget : null,
    title_source: optional.every(item => item.title !== undefined) ? 'provided' : 'fixture_text_fallback',
    rules: { ranked: baseline.rules, reason: baseline.reason, result: control },
    model: null, emit: 'not_attempted', ack: 'unknown', adoption: 'unknown',
  }

  if (mode !== 'rules') {
    const eligible = new Set(optional.map(item => item.ref))
    request.candidates = request.candidates.filter(candidate => eligible.has(candidate.ref))
    let prediction
    try {
      requireValue(mode !== 'lora' || model?.mode === 'lora', 'pure_lora_unavailable')
      requireValue(mode !== 'frozen' || model?.mode === 'frozen', 'frozen_unavailable')
      requireValue(model, 'missing_runner')
      const response = await model.infer(structuredClone(request))
      prediction = validatePrediction(request, response, model.bundle_id)
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error
      trace.fallback = error.message
    }
    if (prediction) {
      const proposed = projection(slot, prediction, baseline.hits, budget, prefix, { selection, limit })
      trace.model = {
        bundle_id: prediction.bundle_id, teacher_arm: model.teacher_arm ?? 'unknown', mode: model.mode,
        selection: selection ?? 'confidence', selected: slot === 'T' ? undefined :
          selectedRefs(prediction, slot === 'W' ? { selection: 'ranked', limit: 3 } : { selection, limit }),
        elapsed_ms: prediction.elapsed_ms, abstain: prediction.abstain, reason: prediction.reason_code,
        ranked: prediction.ranked.map(({ ref, revision, score }) => ({ ref, revision, score })),
        confidence_set: prediction.conformal_selected_refs ?? null, result: proposed,
        index_id: prediction.index_id, encoded: prediction.encoded, indexed: prediction.indexed,
        threshold: prediction.threshold, probability: prediction.abstain_probability,
        abstention_disabled: prediction.abstention_disabled,
        event_count: prediction.event_count,
      }
      if (mode !== 'shadow') {
        result = proposed
        trace.applied_mode = mode
      }
    }
  }
  trace.elapsed_ms = performance.now() - start
  return { trace_id: row.trace_id, slot, mandatory, result, trace }
}
