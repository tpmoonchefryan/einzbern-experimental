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

export function readPerformance(source, bundled) {
  // The full CLI input has a separate hash check in package.mjs.
  if (!bundled && createHash('sha256').update(source).digest('hex') !== protocol)
    throw Error('unverified protocol reader')
  const cmd = bundled ? '["rule-list", "recall-read"].includes(process.argv[2])' :
    '["emx-advise", "emx-warm", "recall"].includes(process.argv[2])'
  let text = replace(source, /function canonicalStringLength\(value\) \{/g, prior =>
    'const emxLocalRead = ' + cmd + ';\n' +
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
