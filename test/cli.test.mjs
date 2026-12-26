import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDelivered } from '../engine/operations.mjs'
import { opaque } from '../traces/store.mjs'

const executable = fileURLToPath(new URL('../emx', import.meta.url))
const demo = readFileSync(new URL('../examples/recall.ndjson', import.meta.url), 'utf8')

function fixture(t) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'emx-cli-'))
  t.after(() => root.remove())
  return (args, input) => spawnSync(process.execPath, [executable, ...args, '--state', root.path], {
    cwd: root.path, encoding: 'utf8', env: { ...process.env, EMX_RUN: '' }, input,
  })
}

test('no default trace, implicit capture, or conflicting opt-ins', t => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'emx-no-data-'))
  t.after(() => root.remove())
  const run = args => spawnSync(process.execPath, [executable, ...args, '--state', root.path],
    { cwd: root.path, encoding: 'utf8', env: { ...process.env, EMX_RUN: '' } })
  for (const args of [['demo'], ['demo', '--no-trace'], ['review']]) {
    const result = run(args)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(readdirSync(root.path), [])
  }
  for (const args of [['demo', '--trace', '--no-trace'], ['demo', '--capture', '--approved', '--task', 'QA'],
    ['feedback', '--trace-id', 'sample'], ['evidence', '--trace-id', 'sample'], ['compare', '--trace-id', 'sample']]) {
    assert.equal(run(args).status, 1)
    assert.deepEqual(readdirSync(root.path), [])
  }
  assert.equal(run(['demo', '--trace']).status, 0)
  const db = join(root.path, 'events.sqlite')
  const before = readFileSync(db)
  assert.equal(run(['demo']).status, 0)
  assert.deepEqual(before, readFileSync(db))
})

test('help makes explicit consent visible on every command that requires it', t => {
  const help = fixture(t)(['--help'])
  assert.equal(help.status, 0)
  for (const command of ['feedback', 'evidence', 'compare']) {
    assert(help.stdout.includes('./emx ' + command + ' --trace '))
  }
})

test('CLI traces a correction through a matching snapshot and a new trace without changing the old decision', t => {
  const run = fixture(t)
  const first = run(['demo', '--trace', '--capture', '--approved', '--task', 'example-series'])
  assert.equal(first.status, 0, first.stderr)
  const id = JSON.parse(first.stdout).trace_id
  const note = run(['feedback', '--trace', '--trace-id', id, '--ref', 'log#D1', '--note', '刚才漏了新决定'])
  assert.equal(JSON.parse(note.stdout).label, 'missed')
  const second = JSON.parse(run(['compare', '--trace', '--trace-id', id, '--mode', 'rules']).stdout)
  assert.notEqual(second.trace_id, id)
  assert.equal(second.comparison.original, id)
  assert.deepEqual(second.comparison.before, ['current#D2'])
  assert.equal(second.comparison.feedback[0].ref, 'log#D1')
  assert.equal(JSON.parse(run(['review']).stdout).traces, 2)
  assert.equal(run(['export', '--trace-id', id, '--kind', 'missed', '--ref', 'log#D1']).status, 1)
  const example = run(['export', '--approved', '--trace-id', id, '--kind', 'missed', '--ref', 'log#D1'])
  assert.equal(JSON.parse(example.stdout).label.ref, 'log#D1')
})

test('live sessions cannot capture private drafts as training samples', t => {
  const run = fixture(t)
  const result = run(['serve', '--live', '--capture', '--approved', '--task', 'label'], demo)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /capture_needs_approved_fixture/)
})

test('the CLI routes each slot separately, with a visible fallback for a missing model', t => {
  const run = fixture(t)
  const write = { ...JSON.parse(demo), slot: 'W', trace_id: 'draft' }
  const proc = run(['serve', '--r-mode', 'lora', '--w-mode', 'rules'], demo + JSON.stringify(write))
  assert.equal(proc.status, 0, proc.stderr)
  const [read, advice] = proc.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(read.trace.fallback, 'missing_run')
  assert.equal(read.trace.applied_mode, 'rules')
  assert.equal(advice.trace.fallback, null)
  assert.deepEqual(advice.result.suggestions, [])
})

test('a trace cannot read a foreign, unoffered or superseded item', async () => {
  const ref = 'minutes:approved#D1'
  const history = [
    { kind: 'opportunity', payload: { source: 'engine', project: opaque('project') } },
    { kind: 'pack', payload: { head: 'head' } },
    { kind: 'emit', payload: { status: 'sent', refs: [ref] } },
  ]
  let head = 'head'
  const library = {
    projectId: 'project', workspaceId: 'library',
    async native() {
      return { schemaVersion: 'tcrn.recall-candidates.v1', workspaceId: 'library',
        headEventHash: head, governanceReview: { targetProjectId: 'project', reasonCode: 'NO_TARGETED_DECISIONS', references: [] } }
    },
    async invoke() {
      return { workspaceId: 'library', headEventHash: head, reasonCode: 'RECALL_READ_READY', records: [{ ref, ok: true }] }
    },
  }
  assert.ok((await readDelivered(library, history, ref)).records[0].ok)
  await assert.rejects(readDelivered(library, history, 'another'), /not_delivered_here/)
  await assert.rejects(readDelivered({ ...library, projectId: 'another' }, history, ref), /not_delivered_here/)
  head = 'other'
  await assert.rejects(readDelivered(library, history, ref), /snapshot_changed/)
})
