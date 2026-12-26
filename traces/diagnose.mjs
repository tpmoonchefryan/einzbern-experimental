export function diagnose(history, ref) {
  const data = kind => history.find(event => event.kind === kind)?.payload
  const pool = data('pool')
  const decision = data('decision')
  const packed = data('pack')
  const sent = data('emit')
  const candidate = pool?.candidates?.find(item => item[0] === ref)
  const rank = decision?.ranking?.findIndex(item => item[0] === ref) ?? -1
  const item = packed?.items?.find(entry => entry[0] === ref)
  const evidence = kind => history.some(e => e.kind === kind && e.payload.ref === ref) ? 'verified' : 'unknown'
  let stage
  if (sent?.refs?.includes(ref)) stage = 'emitted'
  else if (packed?.refs?.includes(ref)) stage = 'packed_only'
  else if (decision?.fallback) stage = decision.fallback
  else if (!candidate) stage = 'outside_observed_pool'
  else if (candidate[3] === 'excluded') stage = candidate[2]
  else if (item?.[1] === 'over_limit') stage = 'over_limit'
  else if (item?.[1] === 'over_budget') stage = 'over_budget'
  else if (decision?.applied === 'rules') stage = 'rule_not_selected'
  else if (decision?.abstain) stage = 'abstained'
  else if (rank < 0) stage = 'not_ranked'
  else if (decision?.selection === 'confidence' && decision?.confidence && !decision.confidence.includes(ref)) stage = 'confidence_filter'
  else stage = 'not_selected'
  return {
    trace_id: history[0].trace_id, ref, role: candidate?.[3] ?? 'unknown', revision: candidate?.[1] ?? null,
    successor: candidate?.[4] ?? null, linked_from: pool?.links?.filter(([, targets]) => targets.includes(ref)).map(([id]) => id),
    rank: rank < 0 ? null : rank + 1, stage, truth: decision?.applied,
    model_proposed: decision?.simulated?.includes(ref) ?? null,
    ack: evidence('ack'), read: evidence('read'), adopted: evidence('action'),
    feedback: history.filter(e => e.kind === 'feedback' && e.payload.ref === ref).map(e => e.payload.label),
  }
}
