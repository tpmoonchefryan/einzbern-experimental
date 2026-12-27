// SPDX-License-Identifier: Apache-2.0
// Build time only, over the pinned 5.11.1 protocol in an isolated staging tree.
// A read still consumes the full source, validates it and computes its own head.
// No projection, parsed event, content digest or verdict is shared with a caller.
import { createHash } from 'node:crypto'

const protocol = '7b079f3b74e36b666fe9ff079b0d8931e8f0b960f6f0fc73754a601813be7e09'

function replace(text, expression, change) {
  if ([...text.matchAll(expression)].length !== 1) throw Error('protocol reader shape changed')
  return text.replace(expression, change)
}

// Only called on the immediate result of the protocol's JSON.parse(text)
// with no reviver. The input must already be in canonical scalar order.
// All other cases, including deep values, go to the original encoder.
function emxOrderedJson(value, level = 0) {
  if (level > 48) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'string') return value.isWellFormed()
  if (typeof value === 'number') return Number.isSafeInteger(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      if (!emxOrderedJson(value[i], level + 1)) return false
    return true
  }
  let previous
  for (const key of Object.keys(value)) {
    if ((previous !== undefined && previous >= key) || /[\ud800-\udfff]/.test(key))
      return false
    previous = key
    if (!emxOrderedJson(value[key], level + 1)) return false
  }
  return true
}

// Keep only the JSON spelling of bounded field names for this one process.
function emxQuoteKey(key, cache) {
  if (!cache || key.length > 64) return JSON.stringify(key) + ':'
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const text = JSON.stringify(key) + ':'
  if (cache.size >= 1024) cache.clear()
  cache.set(key, text)
  return text
}

export function readPerformance(source, bundled) {
  // The full CLI input has a separate hash check in package.mjs.
  if (!bundled && createHash('sha256').update(source).digest('hex') !== protocol)
    throw Error('unverified protocol reader')
  const cmd = bundled ? '["rule-list", "recall-read"].includes(process.argv[2])' :
    '["emx-advise", "emx-warm", "recall"].includes(process.argv[2])'
  let text = replace(source, /function canonicalStringLength\(value\) \{/g, prior =>
    'const emxLocalRead = ' + cmd + ';\n' +
    'const emxQuotes = emxLocalRead ? new Map() : null;\n' +
    emxOrderedJson.toString() + '\n' + emxQuoteKey.toString() + '\n' +
    'const emxInstantCache = emxLocalRead ? new Map() : null;\n' + prior)

  // canonicalValue only validates strings. The resulting length is discarded.
  // Keep the original malformed-Unicode error and every real length check.
  text = replace(text, /if \(typeof item === "string"\)\s+canonicalStringLength\(item\);/g,
    'if (typeof item === "string" && (!emxLocalRead || !item.isWellFormed())) canonicalStringLength(item);')
  // For keys without any surrogate code units, UTF-16 code unit order is
  // scalar order and agrees with UTF-8 byte order. Run the entire original
  // comparison for a supplementary scalar or even one unpaired surrogate.
  text = replace(text,
    /for \(const key of keys\)\s*canonicalStringLength\(key\);\s+keys\.sort\((?:canonical_order_mjs_1\.)?compareCanonicalText\);/g,
    prior => 'if (emxLocalRead && !keys.some(key => /[\\ud800-\\udfff]/.test(key))) keys.sort();\n' +
      '            else {\n                ' + prior + '\n            }')
  text = replace(text, /text: `\$\{JSON\.stringify\(key\)\}:`/g, 'text: emxQuoteKey(key, emxQuotes)')
  // Exact fields are common on event reads. Compare using native order only
  // for simple scalar keys. Every mismatch still uses the pinned checks.
  text = replace(text,
    /function assertExactFields\(value, expected, label\) \{[\s\S]{0,480}?const keys = Object\.keys\(value\);/g,
    prior => prior + '\n' +
      '        if (emxLocalRead && Array.isArray(expected) && !keys.some(k => /[\\ud800-\\udfff]/.test(k)) &&\n' +
      '            expected.every(k => typeof k === "string" && !/[\\ud800-\\udfff]/.test(k)) &&\n' +
      '            keys.sort().join("\\0") === [...expected].sort().join("\\0")) return;')
  // Exact byte-for-byte equality is mandatory, including the final LF.
  // Duplicates, reordered numeric keys, escapes and malformed numbers fall
  // through to the original, preserving its precise rejection reason.
  text = replace(text, /if \(canonicalJson\(parsed\) !== text\) \{/g, prior =>
    'if (emxLocalRead && !Object.prototype.toJSON && !Array.prototype.toJSON &&\n' +
    '        emxOrderedJson(parsed) && JSON.stringify(parsed) + "\\n" === text) return parsed;\n    ' + prior)
  // Pure, immutable BigInt results only. The exact timestamp spelling is the
  // key. No failed validation is cached. Only short-lived CLI readers opt in.
  return replace(text, /function parseStrictInstant\(value\) \{/g, prior =>
    prior + '\n' +
    '    if (!emxInstantCache) return emxParseInstant(value);\n' +
    '    const cached = emxInstantCache.get(value);\n' +
    '    if (cached !== undefined) return cached;\n' +
    '    const result = emxParseInstant(value);\n' +
    '    if (emxInstantCache.size >= 8192) emxInstantCache.clear();\n' +
    '    emxInstantCache.set(value, result);\n' +
    '    return result;\n' +
    '}\nfunction emxParseInstant(value) {')
}
