// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { segmentReader } from '../scripts/segment-reader.mjs'

const root = new URL('../.baselines/einzbern/dist/build/packages/', import.meta.url)
const url = new URL('core/src/akasha.js', root)
const pinned = readFileSync(url, 'utf8')
const protocol = await import(new URL('protocol/src/index.js', root))
const original = await import(url)

function variant(command) {
  const source = segmentReader(pinned, false)
    .replaceAll(/from "(\.[^"]+)"/gu, (_, spec) => 'from "' + new URL(spec, url).href + '"')
    .replace('includes(process.argv[2])', 'includes(' + JSON.stringify(command) + ')')
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
}

test('the shape fast path is bound to the exact parser and an intact per-segment chain pass', () => {
  assert.throws(() => segmentReader(pinned + ' ', false), /unverified segment/)
  assert.throws(() => segmentReader(pinned, true), /segment reader shape/)
  const changed = segmentReader(pinned, false)
  const ending = 'function parseSegment(manifest, segment, bytes)'
  assert.equal(changed.slice(changed.indexOf(ending)), pinned.slice(pinned.indexOf(ending)))
})

const libraryId = 'library:segment-lab'
const deviceId = '1'.repeat(32)
const streamId = protocol.deriveStreamId(libraryId, deviceId)
function fixture(legacy) {
  const events = []
  for (let sequence = 1; sequence <= 4; sequence++) {
    const id = legacy ? protocol.deriveLegacyEventId(streamId, sequence) : protocol.deriveEventId(streamId, sequence)
    events.push(protocol.createEvent({ id, streamId, sequence, occurredAt:'2025-02-01T12:34:56Z',
      priorHash:events.at(-1)?.eventHash ?? null, ...(legacy ? {} : { deviceId, clock:sequence }),
      payload:[null, '😀', { ['__proto__']:true, ['\0']:'value', count:-sequence }, ['\u2028','文字']] },
      legacy ? protocol.LEGACY_EVENT_SCHEMA_VERSION : protocol.EVENT_SCHEMA_VERSION))
  }
  return events
}

test('two-segment reads match original payload, predecessor, envelope, segment and head checks', async () => {
  const variants = await Promise.all(['emx-warm','emx-advise','recall','minutes-record'].map(variant))
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'emx-segment-'))
  try {
    const dir = original.streamDirectory(scratch.path, deviceId)
    mkdirSync(dir, { recursive:true })
    for (const legacy of [false, true]) for (const ndjson of [false, true]) {
      const initial = fixture(legacy)
      const name = 'f'.repeat(64)
      const changes = [
        {}, { sequence:0 }, { sequence:2 }, { id:'wrong' }, { streamId:'stream:different' },
        { priorHash:name }, { priorHash:null }, { priorHash:'invalid' },
        { occurredAt:'2026-02-30T04:03:01Z' }, { occurredAt:'2026-02-23T00:00:01Z' },
        { schemaVersion:'new' }, { payload:'changed' }, { payloadHash:name }, { eventHash:name },
        { payloadHash:'invalid' }, { eventHash:'invalid' }, { extra:1 }, { clock:1 },
        { clock:0 }, { deviceId:deviceId.replace('1','2') }, { deviceId:null },
        { remove:'payload' }, { remove:'sequence' }, { remove:'priorHash' },
        { badBytes:true }, { badDigest:true }, { badHead:true }, { badClock:true },
      ]
      for (const [i, change] of changes.entries()) {
        const events = structuredClone(initial)
        const { badBytes, badDigest, badHead, badClock, remove, ...edit } = change
        Object.assign(events[2], edit)
        if (remove) delete events[2][remove]
        const segments = [0,2].map(start => {
          const pair = events.slice(start, start + 2)
          let text = ndjson ? pair.map(row => protocol.canonicalJson(row)).join('') : protocol.canonicalJson(pair)
          if (start && badBytes) text = ' ' + text
          const file = original.segmentName(start / 2 + 1, ndjson ? 'ndjson' : 'json')
          writeFileSync(join(dir, file), text)
          return { name:file, firstSequence:start + 1, lastSequence:start + 2, bytes:Buffer.byteLength(text),
            sha256:badDigest && start ? name : createHash('sha256').update(text).digest('hex') }
        })
        const manifest = { deviceId, streamId, segments, sequence:4, clockHighWater:badClock ? 5 : 4,
          headEventHash:badHead ? name : initial.at(-1).eventHash, ...(legacy ? { identityScheme:'legacy' } : {}) }
        async function read(reader) {
          try {
            const value = await reader.readStreamEvents(scratch.path, manifest,
              { archivedManifest:{ libraryId }, readFile:async path => readFileSync(path) })
            return { value }
          } catch (error) {
            return { reason:error.reasonCode, message:error.message, details:error.details }
          }
        }
        const expected = await read(original)
        if (i === 0) assert.deepEqual(expected, { value:initial })
        else assert.match(expected.reason ?? '', /^AKASHA_(SEGMENT|EVENT)_CORRUPT$/u, JSON.stringify(change))
        for (const reader of variants) assert.deepEqual(await read(reader), expected, JSON.stringify(change))
      }
    }
  } finally { scratch.remove() }
})
