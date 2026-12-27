export class ReplayError extends Error {}

export function requireValue(condition, code) {
  if (!condition) throw new ReplayError(code)
}

export const defaultReadPolicy = 'fusion'
export const writePolicies = Object.freeze({ minutes: 'lora', card: 'fusion' })
export function projectedMode(slot, kind, readPolicy = defaultReadPolicy) {
  if (slot === 'R') return readPolicy
  requireValue(slot === 'W' && Object.hasOwn(writePolicies, kind), 'invalid_write_kind')
  return writePolicies[kind]
}

const identifier = value => typeof value === 'string' && /^[^\s\p{Cc}]+$/u.test(value)
const relations = ['supersede', 'coexist_related', 'unrelated']
const eventKeys = ['host', 'turn_idx', 'turns_since_last_recall', 'prev_tool_error',
  'error_streak', 'already_shown_count', 'has_recall_output', 'new_min_ids_in_output']

export function parseLines(data) {
  const lines = data.split(/\r?\n/u).filter(line => line.trim())
  requireValue(lines.length > 0, 'empty_jsonl')
  return lines.map(line => {
    try {
      return JSON.parse(line)
    } catch {
      throw new ReplayError('invalid_jsonl')
    }
  })
}

// Build an allowlist projection. Evaluation labels and engine-only state never cross this boundary.
export function modelInput(row) {
  requireValue(identifier(row?.trace_id) && ['R', 'W', 'T'].includes(row.slot), 'invalid_request')
  const { trace_id, slot, input_text, as_of, candidates } = row
  requireValue(typeof input_text === 'string' && typeof as_of === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?$/u.test(as_of) &&
    Number.isFinite(Date.parse(as_of)) && Array.isArray(candidates), 'invalid_request')
  const seen = new Set()
  const clean = candidates.map(candidate => {
    requireValue(identifier(candidate?.ref) && identifier(candidate.revision) &&
      typeof candidate.text === 'string' &&
      ['valid', 'obsolete', 'withdrawn'].includes(candidate.status), 'invalid_candidate')
    const { ref, revision, text, status } = candidate
    requireValue(!seen.has(ref), 'ambiguous_ref')
    seen.add(ref)
    return { ref, revision, text, status }
  })
  const result = { trace_id, slot, input_text, as_of, candidates: clean }
  if (slot === 'T') {
    const features = row.event_features
    requireValue(features && typeof features === 'object' && !Array.isArray(features), 'missing_events')
    result.event_features = Object.fromEntries(eventKeys.map(key => {
      const value = features[key]
      let valid = Number.isSafeInteger(value) && value >= 0
      if (key === 'host') valid = identifier(value)
      if (['prev_tool_error', 'has_recall_output'].includes(key)) valid = typeof value === 'boolean'
      requireValue(valid, 'invalid_event')
      return [key, value]
    }))
  }
  return result
}

export function validateComparison(proof, count) {
  // No record keys, text, status or other authority can come back over
  // this path. Both the full score and the best fragment are cosines.
  const cosine = value => Number.isFinite(value) && Math.abs(value) <= 1.000001
  requireValue(Number.isInteger(count) && count >= 0 && count <= 20 && (proof === null ||
    (proof && Object.keys(proof).length === 4 && cosine(proof.score) && Number.isFinite(proof.margin) &&
      (proof.alignment === null || (Number.isFinite(proof.alignment) && Math.abs(proof.alignment) <= 2.000002)) &&
      Math.abs(proof.margin) <= 2.000002 && Math.abs(proof.score - proof.margin) <= 1.000002 &&
      Array.isArray(proof.others) && proof.others.length === count && proof.others.every(cosine))),
    'invalid_comparison')
  return proof
}

export function validatePrediction(request, output, expectedBundle) {
  requireValue(output?.trace_id === request.trace_id && output.slot === request.slot, 'request_mismatch')
  requireValue(identifier(expectedBundle) && output.bundle_id === expectedBundle, 'bundle_mismatch')
  const validTiming = Number.isFinite(output.elapsed_ms) && output.elapsed_ms >= 0
  requireValue(Array.isArray(output.ranked) && typeof output.abstain === 'boolean' &&
    identifier(output.reason_code) && validTiming, 'invalid_response')
  const candidates = new Map(request.candidates.map(c => [c.ref, c.revision]))
  const ranked = new Set()
  for (const item of output.ranked) {
    requireValue(candidates.has(item?.ref) && candidates.get(item.ref) === item.revision, 'unknown_ref_or_revision')
    requireValue(!ranked.has(item.ref), 'duplicate_prediction')
    requireValue(Number.isFinite(item.score), 'invalid_score')
    requireValue(!('pred_relation' in item) &&
      (item.relation_pred === undefined || relations.includes(item.relation_pred)), 'invalid_relation')
    ranked.add(item.ref)
  }
  if (request.slot === 'T') {
    requireValue(['now', 'later', 'silent'].includes(output.action) &&
      output.abstain === (output.action === 'silent'), 'invalid_action')
  } else {
    requireValue(output.abstain || ranked.size > 0, 'empty_prediction')
  }
  if (output.cross_language !== undefined) {
    const evidence = output.cross_language
    requireValue(request.slot === 'R' && output.abstain && output.reason_code === 'NO_TERM_SUPPORT' &&
      Array.isArray(evidence) && evidence.length <= 12 && evidence.every((item, i) =>
        ranked.has(item?.ref) && Number.isFinite(item.score) && Math.abs(item.score) <= 1.000001 &&
        ((item.background_peak === undefined && item.background_rms === undefined) ||
          (Number.isFinite(item.background_peak) && Math.abs(item.background_peak) <= 1.000001 &&
           Number.isFinite(item.background_rms) && item.background_rms >= .05 && item.background_rms <= 1.000001)) &&
        (item.heading === undefined || (i < 2 && evidence.length >= 3 && evidence.length === candidates.size &&
          evidence[0].subject === undefined && (i === 0 || evidence[0].heading === undefined) &&
          item.heading && !Array.isArray(item.heading) && Object.keys(item.heading).length === 2 &&
          Object.hasOwn(item.heading, 'score') && Object.hasOwn(item.heading, 'phrase_margin') &&
          Number.isFinite(item.heading.score) && Math.abs(item.heading.score) <= 1.000001 &&
          Number.isFinite(item.heading.phrase_margin) && Math.abs(item.heading.phrase_margin) <= 4.000004)) &&
        (item.subject === undefined || (i === 0 && evidence.length >= 3 && evidence.length === candidates.size &&
          item.subject && !Array.isArray(item.subject) &&
          Object.keys(item.subject).every(k => ['score', 'lead', 'background_peak', 'background_rms', 'phrase_margin'].includes(k)) &&
          (!Object.hasOwn(item.subject, 'phrase_margin') || (Number.isFinite(item.subject.phrase_margin) &&
            Math.abs(item.subject.phrase_margin) <= 4.000004)) &&
          Number.isFinite(item.subject.score) && Math.abs(item.subject.score) <= 1.000001 &&
          Number.isFinite(item.subject.lead) && Math.abs(item.subject.lead) <= 2.000002 &&
          Number.isFinite(item.subject.background_peak) && Math.abs(item.subject.background_peak) <= 1.000001 &&
          Number.isFinite(item.subject.background_rms) && item.subject.background_rms >= .05 &&
          item.subject.background_rms <= 1.000001)) &&
        ((item.dense === undefined && item.gap === undefined) ||
          (i === 0 && Number.isFinite(item.dense) && Math.abs(item.dense) <= 1.000001 &&
            Number.isFinite(item.gap) && item.gap >= 0 && item.gap <= 2.000002)) &&
        ((item.pair_floor === undefined && item.pair_gap === undefined) ||
          (i === 0 && evidence.length > 1 && Number.isFinite(item.pair_floor) &&
            Math.abs(item.pair_floor) <= 1.000001 && Number.isFinite(item.pair_gap) &&
            item.pair_gap >= 0 && item.pair_gap <= 2.000002)) &&
        (!i || item.score <= evidence[i - 1].score)) &&
      new Set(evidence.map(item => item.ref)).size === evidence.length, 'invalid_semantic_evidence')
  }
  // This private extension cannot enlarge the ordinary top-12 decision,
  // carry new links, or return a subset that omits a competitor.
  if (output.group_scores !== undefined) {
    const scores = output.group_scores
    requireValue(request.slot === 'R' && request.compare_groups === true &&
      output.abstain && output.reason_code === 'NO_TERM_SUPPORT' && Array.isArray(scores) &&
      scores.length > 12 && scores.length <= 64 && scores.length === candidates.size &&
      request.candidates.every(row => row.status === 'valid') &&
      scores.every((item, i) => ranked.has(item?.ref) && Object.keys(item).length === 4 &&
        Number.isFinite(item.score) && Math.abs(item.score) <= 1.000001 &&
        Number.isFinite(item.background_peak) && Math.abs(item.background_peak) <= 1.000001 &&
        Number.isFinite(item.background_rms) && item.background_rms >= .05 && item.background_rms <= 1.000001 &&
        (!i || item.score <= scores[i - 1].score)) &&
      new Set(scores.map(item => item.ref)).size === scores.length, 'invalid_group_evidence')
  }
  const selected = output.conformal_selected_refs
  if (selected !== undefined) {
    requireValue(Array.isArray(selected) && selected.every(ref => ranked.has(ref)) &&
      new Set(selected).size === selected.length, 'invalid_selection')
  }
  return output
}
