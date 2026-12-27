// SPDX-License-Identifier: Apache-2.0
// Sequential, synthetic-only comparison of a full reference CLI and the actual
// candidate CLI. No service, model, real library or network is used. Linux runs
// the full matrix; --smoke is a small local check, never the full acceptance.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as protocol from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

const [referenceInput, candidateInput, mode='--smoke', evidenceInput] = process.argv.slice(2)
assert(referenceInput && candidateInput && ['--smoke','--smoke-legacy','--full'].includes(mode))
if (mode === '--full') assert.equal(process.platform, 'linux', 'full matrix belongs to the dedicated CPU lab')
if (mode === '--full') assert(evidenceInput, 'the full matrix must retain raw evidence')
const reference = resolve(referenceInput), candidate = resolve(candidateInput)
const evidence = evidenceInput && resolve(evidenceInput)
if (evidence) mkdirSync(evidence)
process.umask(0o077)
const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
const home = realpathSync(scratch.path), device = join(home, '.einzbern')
const cwd = join(home, 'project'), library = join(home, 'library')
mkdirSync(cwd)
const env = { PATH:process.env.PATH, HOME:home, TMPDIR:home, EMX_LAB_HOME:home,
  EINZBERN_HOME:device, EMX_DIAGNOSTIC:'1' }
const at = '2026-12-27T00:00:00Z'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const rows = []

function call(cli, args) {
  const start = performance.now()
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, env, encoding:'utf8', timeout:20000, maxBuffer:16 * 1024 ** 2,
  })
  const ms = performance.now() - start
  let body
  try { body = JSON.parse(result.stdout) } catch { /* retain a failed command below */ }
  if (result.status !== 0) for (const line of (result.stderr ?? '').trim().split('\n').toReversed()) {
    try { const parsed = JSON.parse(line); if (parsed.ok === false) { body = parsed; break } } catch {}
  }
  return { status:result.status, signal:result.signal, timeout:result.error?.code === 'ETIMEDOUT',
    ms, body, stdout:result.stdout ?? '', stderr:result.stderr ?? '',
    stdoutSha256:hash(result.stdout ?? ''), stderrSha256:hash(result.stderr ?? '') }
}
function checked(args) {
  const result = call(reference, args)
  assert.equal(result.status, 0, JSON.stringify(result))
  assert(result.body)
  return result.body
}
function files(root, prefix='') {
  return readdirSync(join(root, prefix), { withFileTypes:true }).flatMap(entry => {
    const path = join(prefix, entry.name)
    assert(entry.isDirectory() || entry.isFile())
    return entry.isDirectory() ? files(root, path) : [{ path, bytes:readFileSync(join(root,path)) }]
  })
}
function compare(label, args, expectedValid, metadata) {
  // Both orders use the same bytes and new CLI processes. Nothing is cached
  // between commands by this harness; source changes invalidate device caches.
  for (const order of [['reference','candidate'], ['candidate','reference']]) {
    const outcomes = Object.fromEntries(order.map(name => [name, call(name === 'reference' ? reference : candidate, args)]))
    const comparable = row => ({ status:row.status, signal:row.signal, timeout:row.timeout, body:row.body })
    const equal = JSON.stringify(comparable(outcomes.candidate)) === JSON.stringify(comparable(outcomes.reference))
    const summarize = row => ({ ...row, bodySha256:row.body === undefined ? null : hash(JSON.stringify(row.body)),
      body:undefined, stdout:undefined, stderr:undefined })
    rows.push({ label, order, ...metadata, equal, valid:expectedValid,
      reference:summarize(outcomes.reference), candidate:summarize(outcomes.candidate),
      reason:outcomes.reference.body?.reasonCode,
      ...(expectedValid ? { head:outcomes.reference.body?.headEventHash,
        references:outcomes.reference.body?.records?.map(row => row.ref) } :
        { refusal:outcomes.reference.body }) })
    if (evidence) writeFileSync(join(evidence, String(rows.length).padStart(3,'0')+'.json'),
      JSON.stringify({ label, order, ...metadata, outcomes }, null, 2)+'\n', { flag:'wx' })
    assert.deepEqual(comparable(outcomes.candidate), comparable(outcomes.reference), label)
    assert.equal(outcomes.reference.status === 0, expectedValid, label)
    if (expectedValid) {
      const body = outcomes.reference.body
      assert.equal(body.reasonCode, 'RECALL_READ_READY')
      assert.equal(body.full, true)
      assert(body.records.every(row => row.ok === true))
      assert.deepEqual(body.records.map(row => row.ref), args[args.indexOf('--refs') + 1].split(','))
      assert.equal(body.records[0].record.body,
        'This complete synthetic body must retain its Unicode text: 雪山 😀.')
    }
  }
}

try {
  checked(['init','--workspace',library,'--at',at,'--project-name','Readback fixture',
    '--project',cwd,'--cloud-hosted','false'])
  const project = checked(['rule-list','--project',cwd]).projectId
  const flags = ['--workspace',library,'--project-id',project]
  const minutes = checked(['minutes-record',...flags,'--at',at,'--actor','agent:fixture',
    '--external-key','FIXTURE-READER','--title','Synthetic readback','--summary','Offline test material',
    '--decisions','Retry the synthetic transfer at most three times.'])
  checked(['knowledge-init','--workspace',library,'--acknowledge-disposable','true'])
  const card = checked(['knowledge-create',...flags,'--at',at,'--scope','project','--external-key','FIXTURE-CARD',
    '--role-scopes','-','--category','workflow','--kind','fact','--tags','fixture',
    '--subject','Synthetic transfer','--summary','Offline test material','--snippet','Read the complete body',
    '--accountable-owner-id','owner:fixture','--source-references','-','--retrieval','default',
    '--freshness','fresh','--last-verified','-','--stale-days','-','--export','metadata-only',
    '--body','This complete synthetic body must retain its Unicode text: 雪山 😀.'])
  const refs = [card.id, minutes.ids[0]+'#D1', minutes.ids[0]]
  const args = ['recall-read','--workspace',library,'--at',at,'--refs',refs.join(','),'--full','true']
  const base = files(library)
  const inputManifest = base.map(row => ({ path:row.path, bytes:row.bytes.length, sha256:hash(row.bytes) }))
  if (evidence) {
    cpSync(library, join(evidence,'fixture'), { recursive:true, errorOnExist:true, force:false })
    writeFileSync(join(evidence,'input-manifest.json'), JSON.stringify(inputManifest,null,2)+'\n',{flag:'wx'})
  }
  const stream = base.find(row => /^akasha\/[^/]+\/manifest\.json$/u.test(row.path))
  assert(stream)
  const originalManifest = JSON.parse(stream.bytes)
  const directory = stream.path.slice(0, stream.path.lastIndexOf('/'))
  const originalEvents = originalManifest.segments.flatMap(segment => {
    const text = base.find(row => row.path === join(directory,segment.name)).bytes.toString('utf8')
    return segment.name.endsWith('.ndjson') ? text.trimEnd().split('\n').map(JSON.parse) : JSON.parse(text)
  })
  const corruptions = [
    ['invalid_json', (events, state) => { state.raw = '{broken\n' }],
    ['noncanonical_bytes', (events, state) => { state.prefix = ' ' }],
    ['segment_digest', (events, state) => { state.segmentDigest = 'a'.repeat(64) }],
    ['segment_size', (events, state) => { state.segmentSize = 1 }],
    ['event_fields', events => { events[0].extra = true }],
    ['device_identity', events => { events[0].deviceId = 'f'.repeat(32) }],
    ['stream_identity', events => { events[0].streamId = 'stream:other' }],
    ['event_sequence', events => { events[0].sequence = 0 }],
    ['event_clock', events => { events[0].clock = 0 }],
    ['event_instant', events => { events[0].occurredAt = '2026-02-30T00:00:00Z' }],
    ['payload_digest', events => { events[0].payloadHash = 'a'.repeat(64) }],
    ['event_digest', events => { events[0].eventHash = 'a'.repeat(64) }],
    ['event_predecessor', events => { events[1].priorHash = 'a'.repeat(64) }],
    ['stream_head', (events, state) => { state.head = 'a'.repeat(64) }],
  ]
  const schemas = mode === '--full' ? ['current','legacy'] : [mode === '--smoke-legacy' ? 'legacy' : 'current']
  const encodings = mode === '--full' ? ['ndjson','json'] : [mode === '--smoke-legacy' ? 'json' : 'ndjson']
  const cases = mode === '--full' ? [['valid',()=>{}],...corruptions] : [['valid',()=>{}],corruptions[4]]
  for (const schema of schemas) for (const encoding of encodings) for (const [label, change] of cases) {
    for (const row of base) writeFileSync(join(library,row.path),row.bytes)
    for (const segment of originalManifest.segments) rmSync(join(library,directory,segment.name),{force:true})
    for (const extension of ['ndjson','json']) rmSync(join(library,directory,'00000001.'+extension),{force:true})
    const events = []
    for (const [index, event] of originalEvents.entries()) {
      const sequence = index + 1
      const legacy = schema === 'legacy'
      events.push(protocol.createEvent({ id:(legacy ? protocol.deriveLegacyEventId : protocol.deriveEventId)(originalManifest.streamId,sequence),
        streamId:originalManifest.streamId, sequence, occurredAt:event.occurredAt,
        priorHash:events.at(-1)?.eventHash ?? null, payload:event.payload,
        ...(legacy ? {} : { deviceId:originalManifest.deviceId, clock:sequence }) },
      legacy ? protocol.LEGACY_EVENT_SCHEMA_VERSION : protocol.EVENT_SCHEMA_VERSION))
    }
    const state = {}
    change(events,state)
    // Legacy streams cannot contain a deviceId/clock field; their insertion
    // is an invalid exact-field case and must keep the same rejection.
    const name = '00000001.'+encoding
    const raw = state.raw ?? (state.prefix ?? '') + (encoding === 'ndjson'
      ? events.map(protocol.canonicalJson).join('') : protocol.canonicalJson(events))
    writeFileSync(join(library,directory,name),raw)
    const manifest = { ...originalManifest, identityScheme:schema === 'legacy' ? 'legacy' : 'einzbern',
      headEventHash:state.head ?? events.at(-1).eventHash, clockHighWater:events.length,
      segments:[{ name, firstSequence:1, lastSequence:events.length, bytes:state.segmentSize ?? Buffer.byteLength(raw),
        sha256:state.segmentDigest ?? hash(raw) }] }
    writeFileSync(join(library,stream.path),protocol.canonicalJson(manifest))
    compare(label,args,label === 'valid',{schema,encoding})
  }
  const report = { schemaVersion:'emx.storage-readback.v1', mode, platform:process.platform, node:process.version,
    referenceSha256:hash(readFileSync(reference)), candidateSha256:hash(readFileSync(candidate)),
    sourceManifestSha256:hash(JSON.stringify(inputManifest)), inputManifest,
    corruptionClasses:mode === '--full' ? corruptions.length : 1, cases:rows.length, rows,
    limits:['No real dataless file is created; native placeholder availability remains a separate Darwin check.',
      'This comparison covers command restart and both reader orders, not concurrent file replacement or model advice.'] }
  if (evidence) writeFileSync(join(evidence,'result.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  console.log(JSON.stringify(report,null,2))
} catch (error) {
  if (evidence) writeFileSync(join(evidence,'failure.json'),JSON.stringify({
    mode, message:error.message, rows, stack:error.stack },null,2)+'\n',{flag:'wx'})
  throw error
} finally { scratch.remove() }
