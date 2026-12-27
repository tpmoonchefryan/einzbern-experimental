// SPDX-License-Identifier: Apache-2.0
// Disposable W evaluation only. The independent calls are never shared
// between drafts, never used to populate a model response or grant a write.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const observerSource = 'actual bindingFor/confirmScope observer'
const text = value => typeof value === 'string' && value.trim().length > 0
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

// Existing W wire replies have no mandatory library identifier. Keep their
// declarations separate from actual client binding/confirmation observations.
export function adviceScope(body, witness, expected) {
  const response = body?.response
  const responseBinding = { workspaceId:response?.workspaceId ?? null, libraryId:response?.libraryId ?? null,
    projectId:response?.governanceReview?.targetProjectId ?? null }
  const declared = []
  for (const [where, value] of [['body',body],['response',response]]) for (const field of ['libraryId','workspaceId']) {
    if (value && Object.hasOwn(value, field)) declared.push({ field:where+'.'+field, value:value[field] })
  }
  const answer = { responseBinding, declared, wireLibraryField:declared.length ? 'present' : 'absent-in-W-contract' }
  if (declared.some(row => typeof row.value !== 'string' || !row.value)) return { ...answer, error:'missing' }
  if (new Set(declared.map(row => row.value)).size > 1 ||
      declared.some(row => row.value !== expected?.workspaceId) ||
      responseBinding.projectId && responseBinding.projectId !== expected?.projectId)
    return { ...answer, error:'scope' }
  const events = witness?.events
  if (!Array.isArray(events) || witness.malformed || !witness.nonce ||
      events.some(row => row?.emxEvalScope !== 'emx.eval.advisory-scope.v1' || row.nonce !== witness.nonce ||
        row.pid !== witness.pid || !['load','binding','confirm','summary'].includes(row.phase)))
    return { ...answer, error:'missing' }
  const load = events.filter(row => row.phase === 'load'), summary = events.filter(row => row.phase === 'summary')
  const scopes = events.filter(row => ['binding','confirm'].includes(row.phase))
  if (load.length !== 1 || summary.length !== 1 || load[0] !== events[0] || summary[0] !== events.at(-1) ||
      scopes[0]?.phase !== 'binding' || scopes.at(-1)?.phase !== 'confirm' ||
      ![load[0].identitySha256,load[0].observerSha256].every(digest) ||
      load[0].observerSha256 !== witness.observerSha256 ||
      load[0].identitySha256 !== witness.expectedIdentitySha256)
    return { ...answer, error:'missing' }
  if (scopes.some(row => typeof row.libraryId !== 'string' || !row.libraryId ||
      typeof row.projectId !== 'string' || !row.projectId || !row.libraryPath || !row.projectPath))
    return { ...answer, error:'missing' }
  if (scopes.some(row => row.libraryId !== expected?.workspaceId || row.projectId !== expected?.projectId ||
      row.libraryPath !== scopes[0].libraryPath || row.projectPath !== scopes[0].projectPath))
    return { ...answer, error:'scope' }
  const last = scopes.at(-1)
  return { ...answer, observedBinding:{ workspaceId:last.libraryId, projectId:last.projectId },
    proof:{ source:observerSource, nonce:witness.nonce,
      observerSha256:load[0].observerSha256, identitySha256:load[0].identitySha256,
      bindingCalls:scopes.filter(row => row.phase === 'binding').length,
      confirmations:scopes.filter(row => row.phase === 'confirm').length },
    overhead:summary[0] }
}

export function boundHead(body, scope) {
  if (!digest(body?.headEventHash))
    return { error:'missing' }
  if (!['workspaceId', 'projectId'].every(key =>
    typeof scope?.[key] === 'string' && scope[key].length && scope[key] === body[key]))
    return { error:'scope' }
  return { head:body.headEventHash }
}

export async function observeHead(read, scope) {
  const start = performance.now()
  const { error, body, status } = await read()
  const ms = Math.round(performance.now() - start)
  return { ms, ...boundHead(error || status !== 0 ? null : body, scope),
    binding:{ workspaceId:body?.workspaceId ?? null, projectId:body?.projectId ?? null },
    command:{ status:status ?? null, reason:error ?? null } }
}

// The laboratory performs a single, known sequence of acknowledged changes.
// An answer outside the observed interval cannot be called a harmless race.
export function assessInterval(attempt, visible, validRefs) {
  const { before, after, totalMs } = attempt.interval
  const order = [...visible.keys()]
  const left = order.indexOf(before.head), right = order.indexOf(after.head)
  const at = order.indexOf(attempt.head)
  let evidence
  if (attempt.bindingChanged || before.error === 'scope' || after.error === 'scope') evidence = 'mismatch'
  else if (attempt.scopeObservationError || before.error || after.error) evidence = 'missing'
  else if (left < 0 || left > right) evidence = 'mismatch'
  else if (!attempt.valid) evidence = 'invalid'
  else if (!validRefs || at < left || at > right) evidence = 'mismatch'
  else if (left !== right) evidence = 'changed'
  else evidence = 'verified'
  return { evidence, bindingChanged:Boolean(attempt.bindingChanged || before.error === 'scope' || after.error === 'scope'),
    headMismatch:left < 0 || left > right || at < left || at > right,
    bindings:{ expected:attempt.scope ?? null, before:before.binding ?? null,
      advice:attempt.responseBinding ?? null, after:after.binding ?? null,
      nativeClient:attempt.observedBinding ?? null },
    ...(attempt.scopeProof ? { scopeProof:attempt.scopeProof } : {}),
    readCommands:{ before:before.command ?? null, after:after.command ?? null },
    heads:{ before:before.head ?? null, advice:attempt.head ?? null, after:after.head ?? null },
    // A legitimate draft can land on an acknowledged intermediate head.
    ...(evidence === 'changed' && right > left + 1 ? { acknowledgedHeads:order.slice(left,right+1) } : {}),
    beforeMs:before.ms, afterMs:after.ms, commandMs:attempt.ms, totalMs }
}

function checkBindings(bindings, original) {
  const required = [bindings?.expected, bindings?.before, bindings?.nativeClient, bindings?.after]
  const all = [...required, bindings?.advice]
  // W can omit both wire library fields. Every declared ID must still agree
  // with the initial draft, including on a completely rebound second attempt.
  const changed = (value,expected) => text(value) && text(expected) && value !== expected
  if (all.some(b => changed(b?.projectId,original?.projectId) || changed(b?.workspaceId,original?.workspaceId) ||
      changed(b?.libraryId,original?.workspaceId)))
    return 'binding_changed'
  if (all.some(b => !text(b?.projectId) || b.libraryId != null && !text(b.libraryId)) ||
      required.some(b => !text(b?.workspaceId)) ||
      bindings.advice.workspaceId != null && !text(bindings.advice.workspaceId)) return 'unverifiable'
}

function validProof(proof, first, nonces) {
  if (proof?.source !== observerSource || !text(proof.nonce) || nonces.has(proof.nonce) ||
      ![proof.observerSha256,proof.identitySha256].every(digest) ||
      proof.observerSha256 !== first?.observerSha256 || proof.identitySha256 !== first?.identitySha256 ||
      ![proof.bindingCalls,proof.confirmations].every(n => Number.isSafeInteger(n) && n > 0)) return false
  nonces.add(proof.nonce)
  return true
}

function validCommandHistory(row) {
  return Number.isSafeInteger(row.attempts) && row.attempts >= 1 &&
    Array.isArray(row.retryDetails) && row.retryDetails.length === row.attempts - 1 &&
    row.retryDetails.every(r => text(r?.stage) && text(r.reason) &&
      [r.elapsedMs,r.waitMs].every(ms => Number.isFinite(ms) && ms >= 0))
}

function classifyAttempt(row, first, nonces) {
  if (!row || typeof row !== 'object') return 'unverifiable'
  const binding = checkBindings(row.bindings, first?.bindings?.expected)
  if (row.bindingChanged === true || binding === 'binding_changed') return 'binding_changed'
  const reads = [row.readCommands?.before, row.readCommands?.after]
  if ([row,...reads].some(c => c?.status != null && c.status !== 0) ||
      reads.some(c => text(c?.reason) && c.reason !== 'ok')) return 'execution_failed'
  if (['missing','invalid'].includes(row.evidence)) return 'unverifiable'
  const { before, advice, after } = row.heads ?? {}
  if (![before,advice,after].every(digest)) return 'unverifiable'
  if (row.headMismatch === true || before === after && advice !== before) return 'wrong_head'
  if (row.contentCorrect === false) return 'content_error'
  if (binding || row.bindingChanged !== false || row.headMismatch !== false || row.contentCorrect !== true ||
      row.status !== 0 || row.reason !== 'ok' || reads.some(c => c?.status !== 0 || ![null,'ok'].includes(c.reason)) ||
      !validCommandHistory(row) || !validProof(row.scopeProof,first?.scopeProof,nonces)) return 'unverifiable'
  if (row.evidence === 'verified' && before === after && row.acknowledgedHeads === undefined) return 'verified'
  if (row.evidence === 'changed' && before !== after) {
    const path = row.acknowledgedHeads === undefined ? [before,after] : row.acknowledgedHeads
    if (Array.isArray(path) && path[0] === before && path.at(-1) === after &&
        path.every(digest) && new Set(path).size === path.length && path.includes(advice)) return 'cross_write_pending'
  }
  return 'unverifiable'
}

// Evaluation receipt for one logical draft. It never runs a command or a
// write. Later evidence cannot erase an execution, binding or content failure.
// At most two read-only rechecks are accepted and only the last may enter a
// simulated queue. All earlier attempts remain in the receipt and denominator.
export function auditSuggestion({ id, kind, attempts }) {
  assert(text(id) && ['minutes','card'].includes(kind))
  assert(Array.isArray(attempts) && attempts.length >= 1 && attempts.length <= 3)
  const nonces = new Set()
  const observations = Array.from(attempts, (row,index) => {
    const attempt = index + 1
    let result = classifyAttempt(row,attempts[0],nonces)
    if (['verified','cross_write_pending'].includes(result) &&
        (row.attempt !== undefined && row.attempt !== attempt || row.result !== undefined && row.result !== result))
      result = 'unverifiable'
    return { ...row, attempt, result }
  })
  const fatal = observations.find(row => !['verified','cross_write_pending'].includes(row.result))
  const terminal = fatal?.result ?? observations.at(-1).result
  const enqueue = terminal === 'verified'
  return { id, kind, terminal, enqueue, selectedAttempt:enqueue ? observations.length : null,
    readOnlyRechecks:observations.length - 1, actualWrites:0,
    first:observations[0], last:observations.at(-1), observations }
}

function checkedAudit(receipt) {
  const audit = auditSuggestion({ id:receipt.id, kind:receipt.kind, attempts:receipt.observations })
  assert(isDeepStrictEqual(audit,receipt), 'inconsistent W audit receipt')
  return audit
}

export function summarizeAudits(receipts) {
  const report = { logicalDrafts:receipts.length, commands:0, readOnlyRechecks:0,
    actualWrites:0, queued:0, byKind:{ minutes:{}, card:{} } }
  const ids = new Set()
  for (const receipt of receipts) {
    const row = checkedAudit(receipt)
    assert(!ids.has(row.id))
    ids.add(row.id)
    report.commands += row.observations.length
    report.readOnlyRechecks += row.readOnlyRechecks
    report.queued += Number(row.enqueue)
    const counts = report.byKind[row.kind]
    counts[row.terminal] = (counts[row.terminal] ?? 0) + 1
  }
  return report
}

// The paired runner gates on intervals.failed. Reconcile its independent raw
// command records with the audited measurements before crediting a success.
// Timing-only rows can still supply elapsed times, never a verified draft.
function approvedInterval(row) {
  if (!row.audit || row.kind !== row.audit.kind || row.valid !== true || row.validRefs !== true ||
      row.evidence !== (row.changing ? 'changed' : 'verified') ||
      row.unexpected !== false || row.bindingChanged !== false || row.scopeObservationError !== null) return false
  const { first, repeat } = row.interval
  const pairs = [[row,first], ...(repeat ? [[row.checked,repeat]] : [])]
  if (row.audit.observations?.length !== pairs.length) return false
  const attempts = []
  for (const [call,measurement] of pairs) {
    const refs = call.wireResponse?.suggestions
    if (!Array.isArray(refs) || !refs.every(text) || refs.length !== new Set(refs).size || call.wireResponse.fallback ||
        call.wireDiagnostic?.slot !== 'W' || call.wireDiagnostic.route !== 'model') return false
    const scope = adviceScope({response:call.wireResponse},call.scopeWitness,row.scope)
    if (scope.error || !isDeepStrictEqual(scope.proof,call.scopeProof) ||
        !isDeepStrictEqual(scope.proof,measurement.scopeProof) ||
        !isDeepStrictEqual(scope.observedBinding,call.observedBinding) ||
        !isDeepStrictEqual(scope.observedBinding,measurement.bindings?.nativeClient) ||
        !isDeepStrictEqual(scope.responseBinding,call.responseBinding) ||
        !isDeepStrictEqual(scope.responseBinding,measurement.bindings?.advice) ||
        !isDeepStrictEqual(row.scope,measurement.bindings?.expected) ||
        call.wireResponse?.headEventHash !== measurement.heads?.advice ||
        call.wireDiagnostic?.head !== measurement.heads?.advice) return false
    attempts.push({ ...measurement, status:call.status, reason:call.reason, attempts:call.attempts,
      retryDetails:call.retryDetails ?? [], contentCorrect:row.kind === 'card' ? call.cardCorrect :
        call === row ? row.validRefs : call.evidence === 'verified' })
  }
  const replay = auditSuggestion({ id:row.audit.id, kind:row.kind, attempts })
  return replay.enqueue && isDeepStrictEqual(replay,row.audit)
}

export function summarizeIntervals(rows) {
  if (rows.every(r => !r.interval)) return undefined
  assert(rows.length && rows.every(r => r.interval))
  const summary = { total:rows.length, first:{}, repeat:{}, rechecked:0, verified:0, failed:0,
    readbacks:0, p95FirstMs:0, p95ActiveMs:0, p95ElapsedMs:0 }
  const initial = [], active = [], elapsed = []
  const add = (bucket, measurement, ms) => {
    const { evidence, beforeMs, afterMs, commandMs, totalMs } = measurement
    assert(['missing', 'mismatch', 'invalid', 'changed', 'verified'].includes(evidence))
    assert([beforeMs, afterMs, commandMs, totalMs].every(n => Number.isSafeInteger(n) && n >= 0))
    assert.equal(commandMs, ms)
    assert(totalMs + 2 >= beforeMs + afterMs + commandMs)
    bucket[evidence] = (bucket[evidence] ?? 0) + 1
    summary.readbacks += 2
  }
  for (const row of rows) {
    const { first, repeat, elapsedMs } = row.interval
    add(summary.first, first, row.ms)
    assert.equal(Boolean(repeat), Boolean(row.checked))
    if (repeat) {
      add(summary.repeat, repeat, row.checked.ms)
      summary.rechecked++
    }
    const activeMs = first.totalMs + (repeat?.totalMs ?? 0)
    assert(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs + 1 >= activeMs)
    initial.push(first.totalMs)
    active.push(activeMs)
    elapsed.push(elapsedMs)
    // A second success cannot erase missing evidence or an observed conflict.
    const verified = (!repeat || row.checked.evidence === 'verified') && approvedInterval(row)
    if (verified) summary.verified++
    else summary.failed++
  }
  const p95 = v => v.sort((a,b) => a - b)[Math.ceil(v.length * .95) - 1]
  summary.p95FirstMs = p95(initial)
  summary.p95ActiveMs = p95(active)
  summary.p95ElapsedMs = p95(elapsed)
  return summary
}
