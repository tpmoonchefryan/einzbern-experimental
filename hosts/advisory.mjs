// SPDX-License-Identifier: Apache-2.0
import { recover } from './recovery.mjs'

// Only draft inference is idempotent. Never wrap a write or a shadow event.
export function advise(infer, pause, now) {
  return recover('W', async control => {
    const reply = await infer(control)
    const { diagnostic, response } = reply
    if (diagnostic?.slot !== 'W' || !diagnostic.head ||
        diagnostic.head !== response?.headEventHash || !Array.isArray(response.suggestions) ||
        !response.suggestions.every(ref => typeof ref === 'string' && ref.length > 0)) throw Error('invalid_advice')
    if (diagnostic.route === 'deferred' && response.fallback === 'index_building' &&
        !response.suggestions.length) return reply
    if (diagnostic.route !== 'model' || response.fallback) throw Error('invalid_advice')
    return reply
  }, { pause, now })
}
