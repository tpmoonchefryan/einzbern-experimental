// SPDX-License-Identifier: Apache-2.0
// Paired, offline resident runs. No device launcher, delivery to hosts, or telemetry.
import assert from 'node:assert/strict'
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'
import { lock } from '../runtime/model-state.mjs'
import { Resident } from '../runtime/resident.mjs'
import { ReplayError } from '../runtime/contract.mjs'

process.umask(0o077)
const [dir, model, output] = process.argv.slice(2)
assert(dir && model && output, 'run-probes.mjs PRIVATE_DIR VERIFIED_MODEL_DESCRIPTOR OUTPUT')
const folder = resolve(dir)
assert(lstatSync(folder).isDirectory() && !(lstatSync(folder).mode & 0o077))
const { python, run, sha } = JSON.parse(readFileSync(model))
assert.equal(sha, lock.sha256)
const { projection, queries } = JSON.parse(readFileSync(join(folder, 'paired.json')))
function load(name, digest) {
  const bytes = readFileSync(join(folder, name))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest)
  return JSON.parse(bytes)
}
const source = load('projection.json', projection)
const rows = load('queries.json', queries)
const gen = prepare({ pool: source.candidates, projectId: source.projectId,
  workspaceId: source.scope.split('/')[0],
  header: { perPromptBytes: 1600, headEventHash: source.head } }, () => true)
const position = new Map(gen.eligible.map((v, i) => [v.ref, i]))
const policies = process.argv.length > 5 ? process.argv.slice(5) : ['lora', 'assisted']
assert(policies.every(name => ['lora', 'assisted', 'fusion'].includes(name)))
const engines = Object.fromEntries(policies.map(readPolicy => [readPolicy,
  new Resident(run, { python, readPolicy, cache: join(folder, 'cache.sqlite'), timeoutMs: 240000 })]))
const invoke = (policy, query) => decide(gen, engines[policy], {
  slot: 'R', query, limit: 8, at: new Date().toISOString(),
})
writeFileSync(output, '', { flag: 'wx' })
try {
  const order = Object.keys(engines)
  for (const policy of order) await invoke(policy, 'warm')
  for (const [i, { query, target }] of rows.entries()) {
    const record = { i }
    for (const policy of order.reverse()) {
      let answer
      const start = performance.now()
      try {
        answer = await invoke(policy, query)
      } catch (err) {
        if (!(err instanceof ReplayError) || !['mandatory_over_budget', 'mandatory_exceeds_limit'].includes(err.message)) throw err
        // No native fallback here. Keep the failed model delivery in the denominator.
        record[policy] = { fallback: err.message, ms: performance.now() - start, refs: [], rank: null }
        continue
      }
      const { result, trace } = answer
      assert.equal(trace.applied_mode, policy)
      assert(!trace.fallback && !trace.mandatory.length && result.bytes <= 1600)
      const m = trace.model
      assert.equal(m.ranked.length, gen.eligible.length)
      const refs = result.refs.map(r => position.get(r))
      assert(refs.every(Number.isInteger))
      record[policy] = {
        raw: target ? m.ranked.findIndex(c => c.ref === target) + 1 : null,
        rank: target ? result.refs.indexOf(target) + 1 || null : null,
        trimmed: result.decisions.some(d => d.reason === 'over_limit'),
        retry: m.retry, selection: m.selection, reason: m.reason, abstain: m.abstain, refs,
        ms: trace.elapsed_ms, bytes: result.bytes,
      }
    }
    appendFileSync(output, JSON.stringify(record) + '\n')
    if (!(i % 200)) console.log('pairs', i)
  }
  console.log('complete', rows.length)
} finally {
  for (const engine of Object.values(engines)) engine.close()
}
