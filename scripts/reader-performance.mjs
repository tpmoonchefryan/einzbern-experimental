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

// Object.keys gives distinct enumerable names. The pinned event input and
// record shapes have distinct ASCII names too. Equal size and membership
// therefore prove exact equality regardless of the original field order.
// Keep the upstream comparison for every mismatch and all other schemas.
function emxSameFields(keys, shape) {
  return keys.length === shape.length && shape.every(key => keys.includes(key))
}

function emxRecordFields(event, compare) {
  const keys = Object.keys(event)
  const shape = eventRecordFields(event.schemaVersion)
  return emxSameFields(keys, shape) || keys.sort(compare).join('\0') === shape.sort(compare).join('\0')
}

// Avoid allocating a stack entry for every punctuation mark in a short
// record. Preserve the original reader's reverse property access order.
// The long-form encoder handles depth 24 onward, including prior ancestors.
// Only quoted field names are retained. Values are revisited on every call.
function emxReaderValue(value, parents) {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') {
    if (!value.isWellFormed()) canonicalStringLength(value)
    return JSON.stringify(value)
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (parents.length >= 24 || !value || typeof value !== 'object' || parents.includes(value))
    return canonicalValue(value, new WeakSet(parents))

  const array = Array.isArray(value)
  if (!array && !isPlainObject(value))
    fail('CANONICAL_VALUE_INVALID', 'Only plain JSON objects, arrays, strings, booleans, null, and safe integers are supported')
  parents.push(value)
  let keys
  if (!array) {
    keys = Object.keys(value)
    if (keys.some(key => /[\ud800-\udfff]/.test(key))) {
      for (const key of keys) canonicalStringLength(key)
      keys.sort(compareCanonicalText)
    } else keys.sort()
  }
  const children = []
  for (let i = (array ? value.length : keys.length) - 1; i >= 0; i--)
    children.push(value[array ? i : keys[i]])
  let text = array ? '[' : '{'
  for (let i = 0; i < children.length; i++) {
    if (i) text += ','
    if (!array) text += emxQuoteKey(keys[i], emxQuotes)
    text += emxReaderValue(children[children.length - i - 1], parents)
  }
  parents.pop()
  return text + (array ? ']' : '}')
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
    emxSameFields.toString() + '\n' + emxRecordFields.toString() + '\n' +
    'const emxInstantCache = emxLocalRead ? new Map() : null;\n' + prior)

  // Keep the pinned stack traversal intact for all other commands and as
  // the depth fallback. Preserve its ancestor chain even at the boundary.
  const encoder = bundled ? emxReaderValue.toString().replace('keys.sort(compareCanonicalText)',
    'keys.sort(canonical_order_mjs_1.compareCanonicalText)') : emxReaderValue.toString()
  text = replace(text, /function canonicalValue\(value\) \{\s*const stack = \[[\s\S]{1,170}?\];\s*const ancestors = new WeakSet\(\);/g,
    prior => encoder + '\n' + prior
      .replace('canonicalValue(value) {', 'canonicalValue(value, prior) {\n' +
        '    if (emxLocalRead && !prior) return emxReaderValue(value, []);')
      .replace('const ancestors = new WeakSet();', 'const ancestors = prior ?? new WeakSet();'))
  // Exact fields are common on event reads. Compare using native order only
  // for simple scalar keys. Every mismatch still uses the pinned checks.
  text = replace(text,
    /function assertExactFields\(value, expected, label\) \{[\s\S]{0,480}?const keys = Object\.keys\(value\);/g,
    prior => prior + '\n' +
      '        if (emxLocalRead && label === "Event inputs" &&\n' +
      '            (expected === EVENT_INPUT_FIELDS || expected === LEGACY_EVENT_INPUT_FIELDS) &&\n' +
      '            emxSameFields(keys, expected)) return;\n' +
      '        if (emxLocalRead && Array.isArray(expected) && !keys.some(k => /[\\ud800-\\udfff]/.test(k)) &&\n' +
      '            expected.every(k => typeof k === "string" && !/[\\ud800-\\udfff]/.test(k)) &&\n' +
      '            keys.sort().join("\\0") === [...expected].sort().join("\\0")) return;')
  // Only replace the field comparison. Independent identity, clock,
  // payload, event and predecessor checks must still run for every event.
  const fields = /const fields = Object\.keys\(event\)\.sort\(((?:canonical_order_mjs_1\.)?compareCanonicalText)\)\.join\("\\0"\);\s*if \(fields !== \[\s*\.\.\.eventRecordFields\(event\.schemaVersion\)\s*\]\.sort\(\1\)\.join\("\\0"\)\)\s*return broken\("fields"\);/g
  text = replace(text, fields, (prior, compare) =>
    'if (emxLocalRead) {\n' +
    '            if (!emxRecordFields(event, ' + compare + ')) return broken("fields");\n' +
    '        } else {\n            ' + prior + '\n        }')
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
