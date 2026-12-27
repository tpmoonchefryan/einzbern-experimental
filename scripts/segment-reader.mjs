// SPDX-License-Identifier: Apache-2.0
// Build-time patch for the two checked 5.11.1 readers. The parser validates
// a freshly decoded envelope. The independent chain pass always reconstructs
// every such event and compares both digests and its predecessor.
import { createHash } from 'node:crypto'

const akasha = '24e0f3933120ee6e5e554bd0c978e479135cbd3ce8df401728e65ae4d68f0cc6'

// Only a current, ordinary, already canonical JSON record can use this
// path. The caller has checked its key set, schema and two digest fields.
// Leave every unusual shape to the original constructor and diagnostics.
function emxDecodedFields(record, protocol) {
  if (record.schemaVersion !== protocol.EVENT_SCHEMA_VERSION ||
      !protocol.eventRecordFields(record.schemaVersion).every(key => Object.hasOwn(record, key)) ||
      !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
      !Number.isSafeInteger(record.clock) || record.clock < 1 ||
      !protocol.isDeviceId(record.deviceId) ||
      (record.sequence === 1 ? record.priorHash !== null :
        typeof record.priorHash !== 'string' || !/^[a-f0-9]{64}$/u.test(record.priorHash))) return false
  protocol.assertProtocolId(record.id)
  protocol.assertProtocolId(record.streamId)
  protocol.assertStrictInstant(record.occurredAt)
  return true
}

export function segmentReader(source, bundled) {
  if (!bundled && createHash('sha256').update(source).digest('hex') !== akasha)
    throw Error('unverified segment parser')
  // The full CLI has a separate checksum in package.mjs. Unbundled
  // modules are patched only inside that private staging directory.
  const protocol = bundled ? 'index_js_1' : 'emxDecodeProtocol'
  const name = 'function validateSegmentEvent(value, manifest, segment, index) {'
  const discard = bundled
    ? '(0, index_js_1.createEvent)((0, index_js_1.eventInputOf)(record), eventSchemaVersion);'
    : 'createEvent(eventInputOf(record), eventSchemaVersion);'
  const verify = (bundled ? '(0, index_js_1.findStreamChainBreak)' : 'findStreamChainBreak') +
    '(events.slice(segment.firstSequence - 1, segment.lastSequence), expected);'
  const parse = 'parseSegment(manifest, segment, bytes)'
  if ([name, discard, verify].some(anchor => source.split(anchor).length !== 2) ||
      source.split(parse).length !== 3 || source.indexOf(discard) < source.indexOf(name) ||
      source.indexOf(discard) > source.indexOf(parse) || source.indexOf(verify) < source.lastIndexOf(parse))
    throw Error('segment reader shape changed')
  const commands = bundled ? ['rule-list','recall-read'] : ['emx-advise','emx-warm','recall']
  const prefix = bundled ? '' : 'import * as emxDecodeProtocol from "../../protocol/src/index.js";\n'
  return prefix + source.replace(name, 'const emxVerifyStream = ' + JSON.stringify(commands) +
      '.includes(process.argv[2]);\n' + emxDecodedFields.toString() + '\n' + name)
    .replace(discard, 'if (!emxVerifyStream || !emxDecodedFields(record, ' + protocol + ')) ' + discard)
}
