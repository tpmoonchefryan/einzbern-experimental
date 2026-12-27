// SPDX-License-Identifier: Apache-2.0
// Replay the frozen development failures through the actual serving policy.
// Labels are used only after decide(); no production library or network input.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs'
import { cpus, platform, arch } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { libraries, matrix, partRecords, partPrompts } from './task-parts.mjs'

const sha = input => createHash('sha256').update(input).digest('hex')
const fields = ['relation', 'form', 'index', 'q', 'lang', 'style']
const identity = row => fields.map(key => row[key]).join('/')

export function frozenCases(raw, fixture) {
  const file = JSON.parse(raw)
  assert.equal(file.schemaVersion, 'einzbern.recall-closeout-cases.v1')
  assert.equal(file.split, 'development')
  assert.equal(file.fixture, sha(fixture))
  assert.equal(file.budget, 1600)
  assert.equal(file.cases.length, 183)
  const seen = new Set(), samples = [...libraries()]
  for (const row of file.cases) {
    assert(['linked', 'direct'].includes(row.relation) && ['label', 'plain'].includes(row.form))
    assert(Number.isInteger(row.index) && Number.isInteger(row.q) && [0, 1].includes(row.lang))
    assert(['topic', 'alias', 'lookup'].includes(row.style))
    const sample = samples[row.index]
    assert(sample && sample.probes.includes(row.q))
    assert.equal(row.domain, sample.domain)
    assert.equal(row.axis, sample.axis)
    assert.deepEqual(row.docs, sample.docs)
    assert.equal(sample.docs.includes(row.q), row.error === 'lost_hit')
    assert(['lost_hit', 'new_false_delivery'].includes(row.error))
    assert(!seen.has(identity(row)))
    seen.add(identity(row))
  }
  assert.equal(file.cases.filter(r => r.error === 'lost_hit').length, 115)
  assert.equal(file.cases.filter(r => r.error === 'new_false_delivery').length, 68)
  return file
}

export function latencySummary(rows) {
  const quantile = (values, p) => values[Math.ceil(values.length * p) - 1]
  const groups = new Map()
  for (const row of rows) {
    assert(Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)
    for (const key of ['all', row.phase, 'direction/' + row.direction, 'axis/' + row.axis,
      'relation/' + row.relation, 'form/' + row.form, 'style/' + row.style]) {
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(row.elapsedMs)
    }
  }
  return Object.fromEntries([...groups].map(([key, values]) => {
    const sorted = values.toSorted((a, b) => a - b)
    return [key, { n:values.length, p50:quantile(sorted, .50), p95:quantile(sorted, .95),
      p99:quantile(sorted, .99), max:sorted.at(-1), mean:values.reduce((a, b) => a + b) / values.length }]
  }))
}

export async function replay({ engine, config, cases, policy = 'fusion', candidate, budget = 1600, journal }) {
  const entered = performance.now()
  assert(['fusion', 'lora', 'assisted', 'frozen'].includes(policy))
  assert(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(candidate), 'a fixed commit or snapshot SHA256 is required')
  assert(Number.isSafeInteger(budget) && budget > 0 && budget <= 1600)
  const fixture = readFileSync(new URL('./task-parts-development.tsv', import.meta.url))
  const rawCases = readFileSync(cases)
  const frozen = frozenCases(rawCases, fixture)
  const scenes = matrix(fixture.toString('utf8'))
  const samples = [...libraries()]
  const load = name => import(pathToFileURL(resolve(engine, name)))
  const { prepare } = await load('engine/generation.mjs')
  const { assemble } = await load('engine/library.mjs')
  const { decide } = await load('policies/resident.mjs')
  const { Resident } = await load('runtime/resident.mjs')
  const { run, python } = JSON.parse(readFileSync(config))
  assert(typeof run === 'string' && typeof python === 'string')
  const resident = new Resident(run, { python, timeoutMs:180000,
    readPolicy:policy === 'frozen' ? 'fusion' : policy })
  // Frozen dense scoring is an evaluation arm, not a selectable daily policy.
  const dense = policy === 'frozen' && resident.model('R', 'frozen')
  const model = dense ? { readPolicy:'frozen', projected:async (slot, scope, pool, query, at) =>
    dense.infer({ slot, trace_id:randomUUID(), input_text:query, as_of:at, candidates:pool }) } : resident
  const sourceNames = ['engine/generation.mjs', 'engine/library.mjs', 'engine/delivery.mjs',
    'policies/resident.mjs', 'policies/semantic.mjs', 'policies/subject.mjs', 'policies/focus.mjs',
    'runtime/resident.mjs', 'runtime/contract.mjs', 'runtime/worker.py', 'runtime/semantic.py', 'runtime/cpu.py']
  const sourceFiles = Object.fromEntries(sourceNames.filter(name => existsSync(resolve(engine, name)))
    .map(name => [name, sha(readFileSync(resolve(engine, name)))]))
  const missingSourceFiles = sourceNames.filter(name => !Object.hasOwn(sourceFiles, name))
  const rows = [], generations = new Map()
  const projectionKey = row => [row.relation, row.form, row.index, row.lang, row.reverse].join('/')
  const ordered = frozen.cases.flatMap(row => [false, true].map(reverse => ({ ...row, reverse })))
    .toSorted((a, b) => projectionKey(a).localeCompare(projectionKey(b)) || identity(a).localeCompare(identity(b)))
  const startedAt = new Date().toISOString()
  const initialRss = process.memoryUsage().rss
  let peakNodeRss = initialRss
  let previousProjection
  // An exclusive journal preserves partial progress without replacing a
  // previous run. It contains identifiers for synthetic cases, never queries.
  const file = journal === undefined ? undefined : openSync(journal, 'wx', 0o600)
  const record = value => { if (file !== undefined) writeSync(file, JSON.stringify(value) + '\n') }
  record({ type:'start', candidate, policy, cases:sha(rawCases), fixture:frozen.fixture, budget })
  try {
    for (const row of ordered) {
      const { reverse } = row
      const key = projectionKey(row)
      if (!generations.has(key)) {
        const { docs } = samples[row.index]
        const projectId = 'closeout-' + key
        const parts = (reverse ? docs.toReversed() : docs)
          .map(q => partRecords(scenes.get(q), row.lang, projectId, row.relation, row.form))
        const { candidates } = assemble({ projectId }, 'sandbox', parts.flatMap(s => s.minutes),
          parts.map(s => s.work), { project:{ records:parts.map(s => s.note) }, user:{ records:[] } })
        const generation = prepare({ pool:candidates, workspaceId:'synthetic', projectId,
          header:{ headEventHash:'sandbox', perPromptBytes:budget } }, () => true)
        const codes = new Map(parts.flatMap(part => part.refs.map((ref, i) => [ref, 4 * part.label + i])))
        assert.equal(generation.eligible.length, 8)
        assert.equal(codes.size, 8)
        generations.set(key, { generation, codes })
      }
      const { generation, codes } = generations.get(key)
      const query = partPrompts(scenes.get(row.q), row.lang)[row.style]
      const phase = !rows.length ? 'process-first' : previousProjection === key ? 'projection-reuse' : 'projection-first'
      const start = performance.now()
      const { result, response, trace } = await decide(generation, model,
        { slot:'R', query, limit:8, at:new Date().toISOString() })
      const elapsedMs = performance.now() - start
      previousProjection = key
      peakNodeRss = Math.max(peakNodeRss, process.memoryUsage().rss)
      assert.equal(trace.mandatory.length, 0)
      assert(result.refs.every(ref => codes.has(ref)))
      assert.equal(result.bytes, Buffer.byteLength(response.context.join('\n')))
      assert(result.bytes <= budget)
      const ids = result.refs.map(ref => codes.get(ref))
      const comparison = trace.model.comparison
      rows.push({ ...Object.fromEntries(fields.map(field => [field, row[field]])),
        error:row.error, axis:row.axis, domain:row.domain, reverse,
        direction:row.lang ? 'zh-en' : 'en-zh', ids, bytes:result.bytes,
        selected:trace.model.selected.length, reason:trace.model.selection,
        ...(comparison && { comparison }), elapsedMs, phase, fallback:trace.fallback,
        modelMs:trace.model.elapsed_ms ?? null })
      record({ type:'row', ...rows.at(-1) })
    }
    assert.equal(rows.length, 366)
    record({ type:'complete', calls:rows.length })
    return { schemaVersion:'einzbern.recall-closeout-run.v1', candidate, policy,
      split:'development', fixture:frozen.fixture, cases:sha(rawCases), budget,
      sourceFiles, missingSourceFiles, startedAt, endedAt:new Date().toISOString(),
      measurementScope:'decide and private resident pipe; CLI startup, service transport and hooks excluded',
      processMs:performance.now() - entered,
      environment:{ platform:platform(), arch:arch(), node:process.version, logicalCpus:cpus().length,
        initialNodeRss:initialRss, peakNodeRss, workerRss:'unknown', resourceIsolation:'coordinator-evidence-required' },
      latency:latencySummary(rows), rows }
  } catch (error) {
    const message = error?.message
    record({ type:'failure', calls:rows.length,
      code:typeof message === 'string' && /^[a-z][a-z0-9_]{0,79}$/u.test(message) ? message : 'execution_failed' })
    throw error
  } finally {
    if (file !== undefined) closeSync(file)
    resident.close()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options:{ engine:{ type:'string' }, config:{ type:'string' },
    cases:{ type:'string' }, policy:{ type:'string', default:'fusion' }, candidate:{ type:'string' },
    budget:{ type:'string', default:'1600' }, journal:{ type:'string' } }, strict:true })
  console.log(JSON.stringify(await replay({ ...values, budget:Number(values.budget) })))
}
