// SPDX-License-Identifier: Apache-2.0
import { setTimeout as sleep } from 'node:timers/promises'
import { randomInt } from 'node:crypto'

const delays = [25, 75, 200]
const transient = new Set(['snapshot_changed', 'index_building', 'service_closed', 'EPIPE', 'ECONNRESET'])

// Only draft inference is idempotent. Never wrap a write or a shadow event.
// A new head in the original scope is allowed. A new binding is not.
export async function advise(infer, pause = sleep, now = () => performance.now()) {
  const deadline = now() + 60000
  let original
  const retries = []
  const remaining = () => {
    const left = Math.floor(deadline - now())
    if (left <= 0) throw Error('service_deadline')
    return left
  }
  const checkScope = (binding, proof) => {
    const scope = [binding.libraryId, binding.libraryPath, binding.entry.projectId, binding.entry.projectPath, proof.user]
    if (!scope.every(v => typeof v === 'string' && v.length)) throw Error('scope_mismatch')
    original ??= scope
    if (scope.some((value, i) => value !== original[i])) throw Error('scope_mismatch')
  }
  for (let attempt = 0; ; attempt++) {
    remaining()
    let reason
    try {
      const reply = await infer({ remaining, checkScope })
      remaining()
      const { diagnostic, response } = reply
      if (!original || diagnostic?.slot !== 'W' || !diagnostic.head ||
          diagnostic.head !== response?.headEventHash || !Array.isArray(response.suggestions) ||
          !response.suggestions.every(ref => typeof ref === 'string' && ref.length > 0)) throw Error('invalid_advice')
      if (diagnostic.route === 'deferred' && response.fallback === 'index_building' &&
          !response.suggestions.length) {
        reason = 'index_building'
      } else if (diagnostic.route !== 'model' || response.fallback) throw Error('invalid_advice')
      if (!reason || attempt === delays.length) {
        return { ...reply, diagnostic: { ...diagnostic, attempts: attempt + 1, retries } }
      }
    } catch (error) {
      reason = error.code ?? error.message
      if (!transient.has(reason) || attempt === delays.length) throw error
    }
    retries.push(reason)
    const delay = delays[attempt]
    await pause(Math.min(remaining(), delay + randomInt(delay)))
  }
}
