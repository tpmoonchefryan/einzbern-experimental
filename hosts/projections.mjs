// SPDX-License-Identifier: Apache-2.0
import { draftBudget, projectionLease } from './recovery.mjs'
import { requireValue } from '../runtime/contract.mjs'

// A client that failed its final filesystem check may notify queued W
// requests on the next fresh proof. Only earlier tickets in that exact
// generation are cancelled. No hint can authorize or evict a projection.
export function draftTickets() {
  const cancelled = new WeakSet()
  return {
    open(gen) {
      // Duplicate notices cannot cancel later arrivals again. All jobs still
      // check the active generation, the connection and the final proof.
      if (cancelled.has(gen)) return () => true
      return () => !cancelled.has(gen)
    },
    cancel(gen, stale, fresh) {
      if (gen && stale === gen.epoch && fresh !== stale) cancelled.add(gen)
    },
  }
}

// Coordinate cache misses. There is no data in this table, only a wakeup per
// exact registry scope and snapshot. A wakeup never authorizes a response.
export function projectionGate({ timeout = 8000, capacity = 48, boundTimeout = draftBudget } = {}) {
  const groups = new Map()
  function wake(key, group, result) {
    if (groups.get(key) !== group || !group) return
    groups.delete(key)
    clearTimeout(group.timer)
    group.resolve(result)
  }
  function finish(key, group, result) {
    group?.detach?.()
    wake(key, group, result)
  }
  return {
    wait(scope, epoch, owner, peer) {
      const key = scope + '/' + epoch
      const prior = groups.get(key)
      if (prior) return prior.promise
      // The first client uses the ordinary need_projection protocol. If
      // capacity is reached, bypass coordination, never bypass validation.
      if (groups.size < capacity && typeof owner === 'string' && owner.length === 36) {
        const group = Promise.withResolvers()
        group.owner = owner
        groups.set(key, group)
        if (peer) {
          const lost = () => finish(key, group, 'projection_lost')
          if (peer.destroyed) return lost()
          // A slow builder can still submit a verified projection after it
          // loses exclusivity. Its close/deadline only owns this connection.
          const deadline = setTimeout(() => {
            lost()
            peer.destroy()
          }, Math.min(boundTimeout, draftBudget))
          deadline.unref()
          group.detach = () => {
            clearTimeout(deadline)
            peer.off('close', lost)
          }
          peer.once('close', lost)
        }
        // Drop the reservation before waking followers. Their existing W
        // retry path rechecks the source and elects one builder on a miss.
        group.timer = setTimeout(() => wake(key, group, 'projection_lost'), peer ? projectionLease : timeout)
        group.timer.unref()
      }
    },
    // A delayed cancellation cannot disturb the next owner of the same epoch.
    abandoned(scope, epoch, owner, changed) {
      const key = scope + '/' + epoch
      const group = groups.get(key)
      if (group && group.owner === owner)
        finish(key, group, changed ? 'snapshot_changed' : 'projection_lost')
    },
    published(scope, epoch) {
      const key = scope + '/' + epoch
      finish(key, groups.get(key), 'published')
    },
  }
}

// The second frame may only supply the requested projection, or abandon it.
// All authority, scope, policy and draft fields remain from the first frame.
export function continuation(initial, frame) {
  requireValue(initial.slot === 'W' && initial.inline === true && !initial.projection &&
    !initial.abandon && frame?.id === initial.id && frame.version === initial.version, 'invalid_request')
  if (frame.abandon === true) {
    requireValue(Object.keys(frame).length === 4 && typeof frame.changed === 'boolean', 'invalid_request')
    return { ...initial, abandon: initial.id, changed: frame.changed }
  }
  requireValue(Object.keys(frame).length === 3 && frame.projection &&
    typeof frame.projection === 'object' && !Array.isArray(frame.projection), 'invalid_projection')
  return { ...initial, projection: frame.projection }
}
