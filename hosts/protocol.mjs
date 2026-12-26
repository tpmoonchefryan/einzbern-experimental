import { hookProtocolOutput } from '../.baselines/einzbern/dist/build/packages/core/src/hook-recall.js'
import { requireValue } from '../runtime/contract.mjs'

export function promptOf(host, body) {
  requireValue(['codex', 'antigravity', 'claude-code', 'kiro'].includes(host), 'invalid_host')
  const event = body.hook_event_name ?? body.hookEventName ?? 'UserPromptSubmit'
  if (event !== 'UserPromptSubmit') return null
  if (host === 'antigravity' && body.invocationNum !== undefined && body.invocationNum !== 0) return null
  const value = host === 'antigravity' ? body.lastUserInput ?? body.prompt : body.prompt
  return typeof value === 'string' && value.trim() ? value : null
}

export function hookOutput(host, lines) {
  if (!lines.length) return host === 'antigravity' ? '{}' : ''
  return hookProtocolOutput(host, 'UserPromptSubmit', lines)
}

export function trigger(features, previous) {
  const duplicate = features.already_shown_count > 0 || features.has_recall_output
  const newEvidence = features.prev_tool_error || features.new_min_ids_in_output > 0
  let reason = 'no_new_evidence'
  let proposed = 'silent'
  if (duplicate) reason = 'already_seen'
  else if (newEvidence) {
    const deferred = features.turns_since_last_recall < 2 || (previous !== undefined && previous === features.turn_idx)
    proposed = deferred ? 'later' : 'now'
    reason = deferred ? 'recent_recall' : 'new_evidence'
  }
  return {
    rule: proposed, reason, duplicate, new_evidence: newEvidence, previous_error: features.prev_tool_error,
    turn: features.turn_idx, since_recall: features.turns_since_last_recall, error_streak: features.error_streak,
    shown: features.already_shown_count, has_output: features.has_recall_output,
    new_minutes: features.new_min_ids_in_output,
  }
}
