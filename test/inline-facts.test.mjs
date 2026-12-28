// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { withFacts, verifyBatch } from '../engine/inline-facts.mjs'
import { nativeRefs } from '../engine/delivery.mjs'
import { completeLive, readEntities } from '../hosts/reference.mjs'
import { hookOutput } from '../hosts/protocol.mjs'
import { countReferences } from '../traces/reference-counts.mjs'

const header = { workspaceId:'workspace:fixture', version:4, headEventHash:'a'.repeat(64) }
const at = '2026-01-04T00:00:00Z'
const digest = text => createHash('sha256').update(text).digest('hex')
const body = '阀门 · 12 N·m\n"LOCK"'
const card = { ref:'knowledge:torque', kind:'card', revision:'2', ok:true,
  record:{ id:'knowledge:torque', revision:2, body, bodySha256:digest(body), freshness:'fresh' } }
const decision = { ref:'minutes:inspection#D2', kind:'minutes', revision:'d2', ok:true,
  record:{ id:'minutes:inspection', decisions:[{ number:2, status:'valid', text:'Check alignment.' }] } }

function fixture(rows, adjust = () => {}) {
  const response = { ...header, perPromptBytes:512, context:rows.map(row => 'Fixture · ' + row.ref),
    references:rows.map(({ ref, kind, revision }) => ({ ref, kind, revision, source:{ ref } })) }
  const calls = []
  const generation = {
    byRef:new Map(rows.map(row => [row.ref, { status:'valid', revision:row.revision,
      bodyBytes:row.record.body && Buffer.byteLength(row.record.body), bodySha256:row.record.bodySha256,
      text:row.record.decisions?.[0]?.text }])),
    valid:() => true,
    async readBatch(refs, options) {
      calls.push({ refs, options })
      const result = { ...header, records:refs.map(ref => structuredClone(rows.find(row => row.ref === ref))),
        schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY', full:options.full }
      adjust(result)
      return result
    },
  }
  return { response, generation, calls }
}

test('one ordered read delivers complete short facts without changing pins, links or ref parsing', async () => {
  const { response, generation, calls } = fixture([card, decision])
  const output = await withFacts(generation, response, at)
  assert.deepEqual(calls, [{ refs:[card.ref, decision.ref], options:{ headEventHash:header.headEventHash, at, full:false } }])
  assert.deepEqual(nativeRefs(output), [card.ref, decision.ref])
  assert.deepEqual(output.references[0].inline, { sha256:digest(body), bytes:Buffer.byteLength(body) })
  assert.deepEqual(output.references[1].source, { ref:decision.ref })
  const lines = JSON.parse(hookOutput('codex', output.context)).hookSpecificOutput.additionalContext.split('\n')
  assert.deepEqual(lines, ['Fixture · ' + JSON.stringify(body) + ' · ' + card.ref,
    'Fixture · "Check alignment." · ' + decision.ref])
  assert(!JSON.stringify(response).includes('LOCK'))
  assert(!JSON.stringify(output.references).includes('LOCK'))
})

test('the exact UTF-8 limit includes quotes, escapes, separators and the second candidate', async () => {
  const { response, generation, calls } = fixture([card, decision])
  response.governanceReview = { references:[{ ref:decision.ref }] }
  response.perPromptBytes = Buffer.byteLength(response.context.join('\n') + JSON.stringify(body) + ' · ')
  const exact = await withFacts(generation, response, at)
  assert.equal(Buffer.byteLength(exact.context.join('\n')), response.perPromptBytes)
  assert(exact.references[0].inline)
  assert(!exact.references[1].inline)
  assert.deepEqual(calls[0].refs, [card.ref])
  response.perPromptBytes--
  assert.deepEqual(await withFacts(generation, response, at), response)
  response.perPromptBytes = Buffer.byteLength(response.context.join('\n'))
  assert.deepEqual(await withFacts(generation, response, at), response)
  assert.equal(calls.length, 2)
})

test('discard the batch on a race, swapped target, stale clause, wrong scope, revision or digest', async () => {
  const changes = [
    r => r.headEventHash = 'b'.repeat(64), r => r.workspaceId = 'workspace:other', r => r.version++,
    r => r.records.reverse(), r => r.records.pop(), r => r.records[0].record.body = 'changed',
    r => r.records[0].revision = '1', r => r.records[0].record.revision = 3,
    r => r.records[0].record.scope = 'user', r => r.records[0].record.freshness = 'stale',
    r => r.records[1].record.decisions[0].number = 1, r => r.records[1].record.decisions[0].status = 'obsolete',
    r => r.records[1].record.decisions[0].text = 'changed', r => r.records[1].ok = false,
    r => {
      r.records[0].record.body = 'different but self-consistent'
      r.records[0].record.bodySha256 = digest(r.records[0].record.body)
    },
  ]
  for (const change of changes) {
    const { response, generation } = fixture([card, decision], change)
    await assert.rejects(withFacts(generation, response, at), /invalid_readback|snapshot_changed/u)
    assert(!response.references.some(item => item.inline))
  }
  const { response, generation } = fixture([card])
  generation.valid = () => false
  await assert.rejects(withFacts(generation, response, at), /snapshot_changed/u)
})

test('an explicit full read can carry historical siblings without accepting a retired target', async () => {
  const { generation } = fixture([decision])
  const result = await generation.readBatch([decision.ref], { full:true })
  result.records[0].record.decisions.unshift({ number:1, status:'obsolete', text:'Old.' })
  verifyBatch(result, [decision.ref], true)
  assert.throws(() => verifyBatch({ ...result, full:false }, [decision.ref], false), /invalid_readback/u)
  result.records[0].record.decisions[1].status = 'obsolete'
  assert.throws(() => verifyBatch(result, [decision.ref], true), /invalid_readback/u)
})

test('a successor published after the request cannot appear even as a title-only or governance hit', async () => {
  const later = '2026-01-04T00:00:00.000000001Z'
  for (const time of [{ recordedAt:later }, { validFrom:later }, { validUntil:at }]) {
    const { response, generation, calls } = fixture([card, decision])
    generation.byRef.get(decision.ref).time = time
    response.perPromptBytes = Buffer.byteLength(response.context.join('\n'))
    response.governanceReview = { references:[{ ref:decision.ref }] }
    await assert.rejects(withFacts(generation, response, at), /snapshot_changed/u)
    response.references[1].time = time
    await assert.rejects(withFacts({}, response, at), /snapshot_changed/u)
    assert.equal(calls.length, 0)
  }
  const { response, generation } = fixture([decision])
  generation.byRef.get(decision.ref).time = { recordedAt:at, validFrom:at, validUntil:later }
  assert((await withFacts(generation, response, at)).references[0].inline)
})

test('native entity reads use the same validated state and hide private or retired fields', async () => {
  const records = new Map([[card.ref, card]])
  const project = { id:'project:studio', revision:7, name:'Studio', path:'/private/studio' }
  const state = { metadata:header, headEventHash:header.headEventHash, projects:[project,
    { id:'project:old', name:'Former', tombstone:true }], tools:[{ id:'tool:gauge', name:'Gauge' }] }
  await readEntities(state, at, [card, { kind:'project', ref:project.id }, { kind:'project', ref:'project:old' },
    { kind:'tool', ref:'tool:gauge' }, { kind:'tool', ref:'tool:missing' }], records)
  assert.equal(records.get(card.ref), card)
  assert.equal(records.get(project.id).record.name, project.name)
  assert.equal(records.get(project.id).revision, '7')
  assert(!JSON.stringify(records.get(project.id)).includes(project.path))
  assert.equal(records.get('tool:gauge').record.name, 'Gauge')
  assert.equal(records.get('project:old').ok, false)
  assert.equal(records.get('tool:missing').ok, false)
  const entity = { ref:project.id, kind:'project', ...records.get(project.id) }
  const counts = countReferences([entity, { ref:'tool:gauge', kind:'tool', ...records.get('tool:gauge') }], false)
  assert.equal(counts.received, 2)
  assert.equal(counts.malformed, 0)
  assert.equal(countReferences([{ ...entity, ref:'project:other' }], false).malformed, 1)
})

test('standalone model delivery follows --cwd and rejects a changed head without affecting shadow output', async t => {
  if (!['darwin','linux'].includes(process.platform)) return t.skip('local volume required')
  const dir = mkdtempDisposableSync('/tmp/emx-lab-')
  const original = process.env
  const previousHome = original.HOME
  t.after(() => {
    process.env = original
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    dir.remove()
  })
  const home = realpathSync(dir.path)
  if (process.platform === 'darwin' && statfsSync(home).type !== 0x1a) return t.skip('requires APFS')
  const device = join(home, '.einzbern')
  const cwd = join(home, 'project')
  const path = join(home, 'library')
  // Keep the native HOME used by os.homedir() in sync with the isolated JS environment.
  process.env.HOME = home
  process.env = { HOME:home, EINZBERN_HOME:device, EMX_LAB_HOME:home, PATH:original.PATH }
  mkdirSync(device)
  mkdirSync(cwd)
  const { initializeLibrary, createProject, recordMinutes } =
    await import('../.baselines/einzbern/dist/build/packages/core/src/workspace.js')
  const { buildGeneration } = await import('../engine/generation.mjs')
  const { nativeRecall } = await import('../engine/global-recall.mjs')
  const { bindingFor, sourceProof } = await import('../engine/identity.mjs')
  const { metadata:{ workspaceId } } = await initializeLibrary({ root:path, createdAt:at })
  const created = await createProject(path, { name:'Studio', externalKey:'STUDIO', occurredAt:at })
  const projectId = created.projects[0].id
  writeFileSync(join(device, 'registry.json'), JSON.stringify({ schemaVersion:'einzbern.registry.v2',
    entries:[{ projectPath:'../project', libraryPath:'../library', libraryId:workspaceId, projectId,
      registeredAt:at, gitRemote:null, cloudHosted:false }] }))
  await recordMinutes(path, { externalKey:'STUDIO-INSPECT', projectId, title:'Gauge', summary:'Coupler',
    decisions:['Read the white dial.'], decidedBy:['agent:fixture'], linkedWorkIds:[], occurredAt:at })
  const binding = await bindingFor({ cwd })
  const now = new Date().toISOString()
  const generation = await buildGeneration(binding, device, now)
  const response = nativeRecall(generation, { host:'cli', query:'STUDIO-INSPECT#D1' })
  const library = { path, projectId, workspaceId }
  const trace = { slot:'R', applied_mode:'lora', as_of:now, elapsed_ms:0 }
  const output = { response, trace, result:{ refs:nativeRefs(response) } }
  const shadow = { ...output, trace:{ ...trace, applied_mode:'rules' } }
  assert.equal(await completeLive(library, cwd, shadow), shadow)
  const result = await completeLive(library, cwd, output)
  assert.match(result.response.context[0], /Read the white dial/u)
  assert.equal(result.result.bytes, Buffer.byteLength(result.response.context.join('\n')))
  assert(!response.references[0].inline)
  const { restartRecord } = await import('../engine/restart.mjs')
  const cache = join(home, 'private')
  mkdirSync(cache, { mode:0o700 })
  const record = async () => restartRecord(cache, 'v1', binding, await sourceProof(binding, device))
  assert((await record()).save(generation, Date.now()))
  const restored = (await record()).restore()
  assert(restored?.valid())
  const restoredResponse = nativeRecall(restored, { host:'cli', query:'STUDIO-INSPECT#D1' })
  const recovered = await withFacts(restored, restoredResponse, now)
  assert.deepEqual(recovered.context, result.response.context)
  assert.deepEqual(recovered.references[0].inline, result.response.references[0].inline)
  await createProject(path, { name:'Other room', externalKey:'OTHER-ROOM', occurredAt:at })
  await assert.rejects(withFacts(restored, restoredResponse, now), /snapshot_changed/u)
  await assert.rejects(completeLive(library, cwd, output), /snapshot_changed/u)
})

test('a failed retry after a confirmed race never hands a fixed instant to the legacy reader', async t => {
  const prior = process.env
  process.env = { ...prior, EMX_NATIVE_RECALL:'0', EMX_DIAGNOSTIC:'0' }
  t.after(() => { process.env = prior })
  const target = new URL('../hosts/reference.mjs?race', import.meta.url)
  async function hosted({ refs:[reason] }) {
    if (reason === 'deadline_after_race')
      throw Object.assign(Error('service_deadline'), { diagnostic:{ retries:['snapshot_changed'] } })
    throw Error(reason)
  }
  const stub = 'data:text/javascript,' + encodeURIComponent('export ' + hosted.toString())
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './bridge.mjs' && context.parentURL === target.href)
        return { shortCircuit:true, url:stub }
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { readResident } = await import(target)
  const read = reason => readResident({ workspace:'/fixture', at:new Date().toISOString(), refs:[reason], full:false })
  for (const fault of ['snapshot_changed', 'deadline_after_race'])
    await assert.rejects(read(fault), { reasonCode:'RECALL_SNAPSHOT_CHANGED' })
  for (const fault of ['service_deadline', 'unsupported_reference', 'index_corrupt'])
    assert.equal(await read(fault), undefined)
})
