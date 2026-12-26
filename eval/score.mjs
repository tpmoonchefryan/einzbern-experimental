import { requireValue, validatePrediction } from '../runtime/contract.mjs'

function checkRanking(fixture, ranked) {
  const first = ranked[0]?.ref
  if (fixture.expected_top1 !== undefined && first !== fixture.expected_top1) return false
  if (fixture.forbidden_top1?.includes(first)) return false
  if (fixture.expected_top2) {
    const top = ranked.slice(0, 2).map(item => item.ref)
    if (top.length !== 2 || !fixture.expected_top2.every(ref => top.includes(ref))) return false
  }
  return true
}

// These tests inspect the unmodified model result, before any engine or display policy.
export function scoreFixtures(fixtures, predictions, bundle) {
  const byId = new Map(predictions.map(p => [p.trace_id, p]))
  const uniqueInputs = new Set(fixtures.map(f => f.trace_id)).size
  requireValue(fixtures.length > 0 && fixtures.length === predictions.length &&
    byId.size === fixtures.length && uniqueInputs === fixtures.length, 'output_count_mismatch')
  const cases = fixtures.map(fixture => {
    const output = validatePrediction(fixture, byId.get(fixture.trace_id), bundle)
    const checks = {}
    if (fixture.expected_top1 || fixture.expected_top2 || fixture.forbidden_top1?.length) {
      checks.ranking = checkRanking(fixture, output.ranked)
    }
    if (fixture.expected_abstain !== undefined) checks.abstention = output.abstain === fixture.expected_abstain
    if (fixture.expected_action !== undefined) checks.action = output.action === fixture.expected_action
    const relations = Object.entries(fixture.expected_relation ?? {}).map(([ref, expected]) => {
      const item = output.ranked.find(entry => entry.ref === ref)
      const actual = item?.relation_pred ?? null
      return { ref, expected, actual, match: expected === actual }
    })
    if (relations.length) checks.relation = relations.every(item => item.match)
    requireValue(Object.keys(checks).length > 0, 'unlabelled_fixture')
    return {
      trace_id: fixture.trace_id, checks, relations, passed: Object.values(checks).every(Boolean),
      ranked_refs: output.ranked.map(item => item.ref), abstain: output.abstain,
      confidence_set: output.conformal_selected_refs ?? null, action: output.action,
    }
  })
  const counts = values => ({ passed: values.filter(Boolean).length, total: values.length })
  const summary = { all: counts(cases.map(item => item.passed)) }
  for (const name of ['ranking', 'abstention', 'action']) {
    const labelled = cases.filter(item => name in item.checks)
    if (labelled.length) summary[name] = counts(labelled.map(item => item.checks[name]))
  }
  const relations = cases.flatMap(item => item.relations)
  if (relations.length) {
    summary.relation = { ...counts(relations.map(item => item.match)),
      missing: relations.filter(item => item.actual === null).length }
  }
  return { bundle, summary, cases }
}
