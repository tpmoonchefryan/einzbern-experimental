// SPDX-License-Identifier: Apache-2.0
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
export function projectionGate({ timeout = 8000, capacity = 48 } = {}) {
  const groups = new Map()
  function finish(key, group, result) {
    if (groups.get(key) !== group || !group) return
    groups.delete(key)
    clearTimeout(group.timer)
    group.resolve(result)
  }
  return {
    wait(scope, epoch, owner) {
      const key = scope + '/' + epoch
      const prior = groups.get(key)
      if (prior) return prior.promise
      // The first client uses the ordinary need_projection protocol. If
      // capacity is reached, bypass coordination, never bypass validation.
      if (groups.size < capacity && typeof owner === 'string' && owner.length === 36) {
        const group = Promise.withResolvers()
        group.owner = owner
        groups.set(key, group)
        group.timer = setTimeout(() => finish(key, group, 'projection_lost'), timeout)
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
