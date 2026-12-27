// SPDX-License-Identifier: Apache-2.0
import { decisionRisk } from '../policies/decision-risk.mjs'
import { indexCause, indexStage } from '../runtime/index-evidence.mjs'
import { consent } from './consent.mjs'

const hosts = new Set(['codex', 'antigravity', 'claude-code', 'kiro', 'devin', 'opencode', 'dsh', 'cli'])
const routes = new Set(['model', 'rules-pinned', 'native'])
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null

// A failed native fallback can otherwise hide the preceding reader fault.
// Keep its bounded classification only, never diagnostic input from the host.
function priorReaderFaults(info) {
  if (info.route !== 'native' || !Array.isArray(info.indexEvidence)) return {}
  const indexEvidence = []
  for (const item of info.indexEvidence.slice(0, 4)) {
    const attempt = count(item?.attempt)
    if (!attempt || attempt > 4 || item.polls !== 0 || !Array.isArray(item.failed) ||
        item.failed.length !== 1 || item.failed[0]?.key !== 'R') continue
    const { reason, stage } = item.failed[0]
    indexEvidence.push({ attempt, polls: 0, failed: [{ key: 'R', reason: indexCause(reason), stage: indexStage(stage) }] })
  }
  return indexEvidence.length ? { indexEvidence } : {}
}

// Only the recall portion of the final host payload. A line can contain UTF-8,
// and only separators between lines count towards the injection budget.
export function measure(context) {
  return { deliveredCount: context.length, deliveredBytes: Buffer.byteLength(context.join('\n')),
    empty: context.length === 0 }
}

// Captured at the start of one candidate request. Never persist a prompt,
// candidate text, host response, path or free-form diagnostic in this receipt.
export function delivery(directory, host, debug, allowReminder = true) {
  const generation = consent(directory)
  let info = { route: 'native', slot: 'R', native: true }
  let finished = false, reminder
  return {
    source(diagnostic) { info = diagnostic },
    notice(query, context, budget) {
      if (!allowReminder || finished || process.env.EMX_DECISION_REMINDER === '0' ||
          !['model', 'native'].includes(info.route) ||
          (info.route === 'native' && info.reason && !['rules_selected','ENOENT','ECONNREFUSED','service_closed','snapshot_changed'].includes(info.reason))) return
      const risk = decisionRisk(query, context, budget)
      reminder = risk?.code
      return risk ? { decisionReminder: risk } : undefined
    },
    failed() {
      if (finished) return
      finished = true
      try {
        debug?.({ route: 'error', slot: 'R', reason: 'recall_failed', stage: 'delivery',
          attemptedRoute: info.route, previousReason: info.reason, attempts: info.attempts ?? 0,
          retries: info.retries ?? [], retryDetails: info.retryDetails ?? [], elapsedMs: info.elapsedMs,
          ...priorReaderFaults(info) })
      } catch { /* Preserve the native exit status. */ }
    },
    // The stable launcher owns stdout. A formatted hook reply is observable
    // here, but its transport and any use by the host remain unobserved.
    async hook(lines, render) {
      try {
        const output = await render()
        if ((typeof output === 'string' && output.length) || (output === null && !lines.length))
          await this.finish(lines, undefined, false, true)
        else this.failed()
        return output
      } catch (error) {
        this.failed()
        throw error
      }
    },
    async finish(lines, nativeIndexed, overBudget = false, rendered = false) {
      if (finished) return
      finished = true
      try {
        const point = host === 'cli' ? 'cli_write' : rendered === true ? 'hook_result' : 'unknown'
        const metrics = { ...measure(lines), overBudget: overBudget === true, deliveryPoint:point }
        if (info.route === 'native') info = { ...info, indexedCount: count(nativeIndexed) }
        debug?.({ route: info.route, ...info, ...metrics, reminder })
        if (!generation || !hosts.has(host) || !routes.has(info.route) || info.slot !== 'R') return
        const allowed = () => generation === consent(directory)
        if (!allowed()) return
        const { Journal } = await import('./store.mjs')
        const journal = new Journal(directory, 1, allowed)
        try {
          journal.recordDelivery({ host, route: info.route,
            sourceTrace: uuid.test(info.trace) ? info.trace : null,
            indexedCount: count(info.indexedCount), selectedCount: count(info.selectedCount),
            pinnedCount: count(info.pinnedCount), packedCount: count(info.packedCount),
            ...metrics })
        } finally { journal.close() }
      } catch { /* Optional instrumentation cannot invalidate a prepared response. */ }
    },
  }
}
