// SPDX-License-Identifier: Apache-2.0
import { requireValue } from '../runtime/contract.mjs'

// Isolate minutes and cards, count queued calls as active, and keep a full
// warm useful even when building the reader takes longer than the idle timer.
export function adviceWorkers(create, { now = () => performance.now(), timer = setTimeout, cancel = clearTimeout } = {}) {
  const entries = new Map()
  const idleMs = 45000
  const warmMs = 180000
  let keepUntil = 0, closed = false
  function schedule(kind, item, delay) {
    const handle = timer(() => {
      if (entries.get(kind) !== item || item.handle !== handle || item.active) return
      const left = keepUntil - now()
      if (left > 0) return schedule(kind, item, Math.ceil(left))
      entries.delete(kind)
      item.runtime.close()
    }, delay)
    item.handle = handle
    handle.unref()
  }
  return {
    async run(kind, fn) {
      requireValue(kind === 'minutes' || kind === 'card', 'invalid_write_kind')
      requireValue(!closed, 'service_closed')
      let item = entries.get(kind)
      if (!item) {
        item = { runtime: create(), active: 0 }
        entries.set(kind, item)
      }
      if (item.handle) cancel(item.handle)
      item.handle = undefined
      item.active++
      try {
        return await fn(item.runtime)
      } finally {
        item.active--
        if (!closed && !item.active) schedule(kind, item, Math.max(idleMs, Math.ceil(keepUntil - now())))
      }
    },
    retain() { keepUntil = now() + warmMs },
    online(kind) { return entries.get(kind)?.runtime.running === true },
    status() { return { minutes: this.online('minutes'), card: this.online('card') } },
    close() {
      closed = true
      for (const item of entries.values()) {
        if (item.handle) cancel(item.handle)
        item.runtime.close()
      }
      entries.clear()
    },
  }
}
