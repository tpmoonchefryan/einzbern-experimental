// SPDX-License-Identifier: Apache-2.0
import { recover } from './recovery.mjs'
import { requireValue } from '../runtime/contract.mjs'

const identifier = value => typeof value === 'string' && /^[^\s\p{Cc}]+$/u.test(value)

export function validateSuggestions(response, lineCount = Infinity) {
  const { suggestions, relations = [] } = response ?? {}
  requireValue(Array.isArray(suggestions) && suggestions.length <= 3 && suggestions.every(identifier) &&
    new Set(suggestions).size === suggestions.length && Array.isArray(relations) &&
    relations.length === suggestions.length, 'invalid_advice')
  for (const [i, item] of relations.entries()) {
    requireValue(item?.ref === suggestions[i] && identifier(item.revision) &&
      ['duplicate', 'supplement', 'coexist', 'conflict'].includes(item.relation), 'invalid_advice')
    if (item.relation === 'supplement' || item.coveredLines !== undefined) {
      requireValue(Array.isArray(item.coveredLines) && item.coveredLines.every((line, index, lines) =>
        Number.isSafeInteger(line) && line >= 0 && line < lineCount && (!index || line > lines[index - 1])),
      'invalid_advice')
    }
  }
}

export function validateAdvice(reply) {
  const { diagnostic, response } = reply ?? {}
  requireValue(diagnostic?.slot === 'W' && identifier(diagnostic.head) &&
    diagnostic.head === response?.headEventHash, 'invalid_advice')
  validateSuggestions(response)
  if (diagnostic.route === 'deferred' && response.fallback === 'index_building' &&
      !response.suggestions.length) return reply
  requireValue(diagnostic.route === 'model' && !response.fallback, 'invalid_advice')
  return reply
}

// Only draft inference is idempotent. Never wrap a write or a shadow event.
export function advise(infer, pause, now) {
  return recover('W', async control => validateAdvice(await infer(control)), { pause, now })
}
