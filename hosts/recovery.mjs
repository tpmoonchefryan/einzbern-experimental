// SPDX-License-Identifier: Apache-2.0
import { randomInt } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { indexKeys, indexCause, indexFailures, indexStage } from '../runtime/index-evidence.mjs'

const transient = new Set(['snapshot_changed', 'index_building', 'index_busy', 'service_closed', 'EPIPE', 'ECONNRESET'])
const reasons = new Set([...transient, ...indexFailures, 'inactive', 'scope_mismatch', 'unsafe_source', 'unsupported_volume',
  'LIBRARY_AMBIGUOUS', 'LIBRARY_NOT_REGISTERED', 'USER_DISABLED', 'LIBRARY_REGISTRY_MISMATCH',
  'unsupported_reference', 'invalid_readback', 'governance_incomplete',
  'different_device', 'private_socket_required', 'invalid_request', 'invalid_projection', 'targeted_review',
  'unregistered_project', 'service_deadline', 'service_unavailable', 'rules_selected', 'response_too_large',
  'wrong_reply', 'invalid_advice', 'invalid_recall', 'invalid_warm', 'index_failed', 'index_deadline',
  'source_capacity', 'unverified_library', 'native_settings_required', 'cards_incomplete', 'invalid_budget', 'inference_timeout', 'projection_lost',
  'mandatory_over_budget', 'mandatory_exceeds_limit', 'unresolved_successor', 'outside_linux_lab', 'EACCES', 'ENOENT', 'ECONNREFUSED', 'EMFILE', 'EAGAIN'])
const stages = new Set(['binding', 'inventory', 'request', 'projection', 'publish', 'verify', 'poll', 'backoff'])
const delays = [25, 75, 200]
const maxDraftAttempts = 16
export const draftBudget = 60000
// A connected publisher gets one ordinary attempt's share of the budget
// exclusively. The extra attempts for changing snapshots do not apply here.
export const projectionLease = Math.floor(draftBudget / (delays.length + 1))

export function safeReason(error) {
  const reason = error?.code ?? error?.message
  return reasons.has(reason) ? reason : 'unknown'
}

// A unique-library lookup has no project path. Pin its verified directory
// instead, and reject retries that acquire a different kind of binding.
function retryScope(binding, proof) {
  const { libraryId, libraryPath, entry, via, cwd } = binding
  const { projectId, projectPath } = entry
  const single = via === 'single-library'
  const directory = single ? cwd : projectPath
  if (![libraryId, libraryPath, directory, proof.user].every(v => typeof v === 'string' && v.length))
    throw Error('scope_mismatch')
  if (single) {
    if (projectId !== null || projectPath !== null || !isAbsolute(directory)) throw Error('scope_mismatch')
  } else if (projectId === null) {
    if (via !== 'project-path' || !isAbsolute(directory)) throw Error('scope_mismatch')
  } else if (typeof projectId !== 'string' || !projectId.length) throw Error('scope_mismatch')
  return [libraryId, libraryPath, projectId, directory, proof.user, single]
}

// A retry must start at binding resolution, never with a saved projection.
// Do not call this for commits, writes, T events or telemetry.
export async function recover(slot, run, { pause = sleep, now = () => performance.now() } = {}) {
  const budget = { R: 6500, warm: 3600000, W: draftBudget }[slot]
  if (!Number.isFinite(budget)) throw Error('invalid_request')
  const started = now()
  const retries = [], retryDetails = []
  // These keys come from the client's own inventory, never from a socket
  // response. A succession of distinct snapshots is evidence of progress,
  // not permission to skip a new inventory or the final proof.
  const observed = new Set()
  let original, stage, attempts = 0
  const remaining = () => {
    const left = Math.floor(started + budget - now())
    if (left <= 0) throw Error(slot === 'warm' ? 'index_deadline' : 'service_deadline')
    return left
  }
  function checkScope(binding, proof) {
    const scope = retryScope(binding, proof)
    original ??= scope
    if (scope.some((v, i) => v !== original[i])) throw Error('scope_mismatch')
  }
  // Only fixed stage names and elapsed durations can reach a diagnostic.
  const projections = process.env.EMX_DIAGNOSTIC === '1' ? [] : null
  const indexEvidence = projections ? [] : null
  const timings = slot === 'W' && projections ? {} : null
  let prior = started
  const mark = value => {
    if (timings) {
      const tick = now()
      if (stage) timings[stage] = (timings[stage] ?? 0) + Math.max(0, tick - prior)
      prior = tick
    }
    stage = stages.has(value) ? value : 'unknown'
  }
  const stats = () => {
    mark(stage)
    return { attempts, retries, retryDetails, stage, elapsedMs: Math.max(0, Math.round(now() - started)),
      ...(projections?.length ? { projections } : {}),
      ...(indexEvidence?.length ? { indexEvidence } : {}),
      ...(timings && { timings: Object.fromEntries(Object.entries(timings).map(([k, ms]) => [k, Math.round(ms * 100) / 100])) }) }
  }
  try {
    for (;;) {
      remaining()
      attempts++
      mark('binding')
      let checked = false, advanced = false
      const entered = now()
      const retryable = error => {
        const why = safeReason(error)
        if (attempts <= delays.length)
          return transient.has(why) || (slot === 'W' && why === 'projection_lost')
        return slot === 'W' && attempts < maxDraftAttempts && advanced && why === 'snapshot_changed'
      }
      let reason
      try {
        const reply = await run({ remaining, mark, retryable,
          // Give a small in-progress read a chance to report the actual
          // SQLite result. First and last attempts keep the short wait.
          followIndex: slot === 'R' && attempts <= delays.length &&
            ['index_building', 'index_busy'].includes(retries.at(-1)),
          indexFailure(polls, states, causes, phases) {
            if (!indexEvidence || indexEvidence.at(-1)?.attempt === attempts ||
                !Number.isSafeInteger(polls) || polls < 0) return
            const failed = indexKeys.filter(k => states[k] === 'failed').map(key => ({
              key, reason: indexCause(causes?.[key]), stage: indexStage(phases?.[key]),
            }))
            if (failed.length) indexEvidence.push({ attempt: attempts, polls, failed })
          },
          projection(source) {
            if (projections && ['verified_restart', 'engine', 'engine_saved'].includes(source))
              projections.push({ attempt: attempts, source })
          },
          checkScope(binding, proof) {
            checkScope(binding, proof)
            checked = true
            if (slot !== 'W') return
            const key = proof.key
            const valid = typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key)
            advanced = valid && observed.size > 0 && !observed.has(key)
            if (valid) observed.add(key)
          } })
        remaining()
        if (!checked) throw Error('scope_mismatch')
        if (slot !== 'W' || reply.diagnostic.route !== 'deferred' || attempts > delays.length)
          return { ...reply, diagnostic: { ...reply.diagnostic, ...stats() } }
        reason = 'index_building'
      } catch (error) {
        if (!retryable(error)) throw error
        reason = safeReason(error)
      }
      // Avoid repeatedly sleeping 200–399 ms behind verified new heads.
      // Keep the original schedule for a lost service or a stalled index.
      const moving = attempts >= 3 && advanced && reason === 'snapshot_changed'
      const delay = moving ? 70 : delays[Math.min(attempts, delays.length) - 1]
      const waitMs = Math.min(remaining(), delay + randomInt(delay))
      retries.push(reason)
      retryDetails.push({ stage, reason, elapsedMs: Math.round(now() - entered), waitMs })
      mark('backoff')
      await pause(waitMs)
    }
  } catch (error) {
    const reason = safeReason(error)
    throw Object.assign(Error(reason), { diagnostic: { route: 'error', slot, reason, ...stats() } })
  }
}

// A changed epoch restarts the entire wait, including starting all three jobs.
// A failed job, missing index or a changed binding cannot be reported as ready.
export function warmIndex(request, wait, options = {}) {
  return recover('warm', async control => {
    let epoch, head, projectionSource, polls = 0, missed = 0
    for (;;) {
      // A busy resident may miss a status sample during authority replay.
      // Only an acknowledged warm may be observed again. Never replay start
      // or accept a timeout as readiness. Keep the original head and budget.
      let result
      try {
        result = await request(!polls, control)
      } catch (error) {
        if (!wait || !polls || !error.socketTimeout || error.message !== 'service_deadline' || missed >= 3)
          throw error
        // Full validation on a cold library can monopolize the event loop
        // for tens of seconds. Space the three observations exponentially
        // instead of consuming all of them in the same busy interval.
        const backoff = 2000 * 5 ** missed++
        control.mark('poll')
        await (options.pause ?? sleep)(Math.min(backoff, control.remaining()))
        control.remaining()
        continue
      }
      projectionSource ??= result.diagnostic?.projectionSource
      const r = result.response
      if (!result.epoch || !r?.head || !r.indexes) throw Error('invalid_warm')
      epoch ??= result.epoch
      head ??= r.head
      if (epoch !== result.epoch || head !== r.head) throw Error('snapshot_changed')
      const keys = indexKeys
      const states = keys.map(key => r.indexes[key])
      if (states.includes('failed')) {
        const failures = keys.filter(key => r.indexes[key] === 'failed')
          .map(key => r.indexErrors?.[key])
        const cause = failures[0]
        if (r.indexReady !== false || !states.every(v => ['cold', 'building', 'ready', 'failed'].includes(v)))
          throw Error('invalid_warm')
        control.indexFailure(polls, r.indexes, r.indexErrors, r.indexStages)
        // Only a single confirmed cause can authorize a fresh attempt.
        if (indexFailures.includes(cause) && failures.every(value => value === cause) &&
          Object.keys(r.indexErrors).every(key => keys.includes(key) && r.indexes[key] === 'failed'))
          throw Error(cause)
        throw Error('index_failed')
      }
      if (states.some(v => !['cold', 'building', 'ready'].includes(v)) ||
          r.indexReady !== states.every(v => v === 'ready')) throw Error('invalid_warm')
      if (r.sourceReady !== undefined && typeof r.sourceReady !== 'boolean') throw Error('invalid_warm')
      const ready = r.indexReady && r.sourceReady !== false
      if (!wait || ready)
        return { ...result, diagnostic: { route: ready ? 'ready' : 'building', slot: 'warm', polls, ...(missed ? { missed } : {}),
          ...(projectionSource ? { projectionSource } : {}) } }
      control.mark('poll')
      await (options.pause ?? sleep)(Math.min(100 * 2 ** Math.min(polls++, 4), 1500, control.remaining()))
      control.remaining()
    }
  }, options)
}
