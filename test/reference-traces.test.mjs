// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { countReferences, referenceFields } from '../traces/reference-counts.mjs'

test('read accounting includes work, repeated rows and unavailable targets', () => {
  const work = { ref:'work:local', kind:'work', ok:true, record:{ id:'work:local' } }
  const minute = { ref:'minutes:test#D1', kind:'minutes', ok:true,
    record:{ id:'minutes:test', decisions:[{ number:2, status:'obsolete' }] } }
  const rows = [work,work,minute,{ ok:false },null,{ ...work, record:{ id:'work:other' } }]
  assert.deepEqual(countReferences(rows, true), { received:6, current:0, obsolete:0, cards:0, work:2,
    unavailable:2, malformed:2, siblingHistory:1 })
  assert.equal(countReferences([minute], false).malformed, 1)
  assert.equal(countReferences([{ ...minute, ref:'minutes:test#D999999999999999999' }], true).malformed, 1)
  assert(Object.isFrozen(referenceFields))
})

async function exercise(base) {
  const { strict: check } = await import('node:assert')
  const { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { createHash } = await import('node:crypto')
  const { beginReference } = await import(base + 'reference.mjs')
  const { Journal } = await import(base + 'store.mjs')
  const { setTelemetry } = await import(base + 'consent.mjs')
  const dir = join(process.env.HOME, '.local/share/emx')
  const marker = join(process.env.EINZBERN_HOME, 'user-disabled')
  mkdirSync(process.env.EINZBERN_HOME, { mode:0o700 })
  const id = 'minutes:test-private', body = '仅供单元测试'
  const card = 'knowledge:known-only-here'
  const refs = [{ ref:id + '#D2', kind:'minutes' }, { ref:card, kind:'card' },
    { ref:'work:missing', kind:'work' }]
  const reply = { schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY',
    workspaceId:'private-scope', full:true, records:[
      { ...refs[0], ok:true, status:'obsolete', record:{ id, decisions:[
        { number:1, status:'obsolete' }, { number:2, status:'valid', text:body }] } },
      { ...refs[1], ok:true, record:{ id:card, body, bodySha256:createHash('sha256').update(body).digest('hex') } },
      { ...refs[2], ok:false, reasonCode:'UNAVAILABLE' },
    ] }
  const json = JSON.stringify(reply) + '\n'
  const params = [refs, reply, json]
  check.equal(beginReference(), undefined)
  process.env.EMX_DIAGNOSTIC = '1'
  const debug = beginReference()
  await debug(...params)
  await debug(...params)
  delete process.env.EMX_DIAGNOSTIC
  check(!existsSync(dir))
  setTelemetry(dir, true)
  const stale = beginReference()
  setTelemetry(dir, false)
  setTelemetry(dir, true)
  await stale(...params)
  const revoked = beginReference()
  writeFileSync(marker, '')
  check.equal(beginReference(), undefined)
  await revoked(...params)
  unlinkSync(marker)
  const device = process.env.EINZBERN_HOME
  process.env.EINZBERN_HOME = process.env.HOME
  check.equal(beginReference(), undefined)
  process.env.EINZBERN_HOME = device
  for (const invalid of [{ reasonCode:'failed' }, { records:reply.records.toReversed() },
    { records:[] }, { full:'true' }]) await beginReference()(refs, { ...reply, ...invalid }, json)
  check(!existsSync(join(dir, 'events.sqlite')))
  const once = beginReference()
  await once(...params)
  await once(...params)
  const journal = new Journal(dir)
  const expected = { requested:3, received:3, current:1, obsolete:0, siblingHistory:1, unavailable:1,
    cards:1, work:0, malformed:0, bytes:Buffer.byteLength(json) }
  const summary = journal.review()
  check.deepEqual(summary.references, { responses:1, ...expected })
  check.deepEqual([summary.read_evidence, summary.traces, summary.incomplete, summary.delivered.requests],
    [0,0,0,0])
  check.throws(() => journal.recordReference({ ...expected, bytes:body }), /invalid_reference_counts/)
  journal.recordReference({ ...expected, body, workspaceId:reply.workspaceId })
  setTelemetry(dir, false)
  check.equal(beginReference(), undefined)
  const rows = journal.db.prepare("SELECT payload FROM events WHERE kind='reference'").all()
  check.equal(rows.length, 2)
  for (const row of rows) check.deepEqual(JSON.parse(row.payload), expected)
  journal.close()
  const raw = readFileSync(join(dir, 'events.sqlite'))
  for (const forbidden of [id, body, card, reply.workspaceId, 'work:missing', process.env.HOME])
    check(!raw.includes(forbidden))
}

test('explicit read counters have isolated consent and never imply adoption', t => {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'reference-'))
  t.after(() => tmp.remove())
  const home = realpathSync(tmp.path)
  const base = JSON.stringify(new URL('../traces/', import.meta.url))
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
    'await (' + exercise.toString() + ')(' + base + ')'], {
    cwd:home, env:{ HOME:home, EINZBERN_HOME:join(home, '.einzbern'), PATH:process.env.PATH },
    encoding:'utf8', timeout:30000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  const events = result.stderr.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s))
  assert.equal(events.length, 1)
  const [{ slot, ...counts }] = events
  assert.equal(slot, 'readback')
  assert.deepEqual(Object.keys(counts).sort(), [...referenceFields].sort())
  assert(Object.values(counts).every(Number.isSafeInteger))
  assert.equal(counts.obsolete, 0)
  assert.equal(counts.siblingHistory, 1)
})
