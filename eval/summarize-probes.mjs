// SPDX-License-Identifier: Apache-2.0
// Pair by row and check ranks against a second execution of the real policy.
// Emit aggregates only. No prompt, title, source ID or free-form feedback.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { assist, retryTarget } from '../policies/focus.mjs'
import { prepare } from '../engine/generation.mjs'
import { deliver } from '../engine/delivery.mjs'

const lines = file => readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s))
const read = file => JSON.parse(readFileSync(file))
const count = (rows, ok) => rows.filter(ok).length
const rnd = x => Math.round(x * 10000) / 10000

function load(dir, real) {
  const queries = read(join(dir, 'queries.json'))
  const results = lines(real)
  const ranks = lines(join(dir, 'stages.ndjson'))
  assert.equal(queries.length, results.length)
  assert.equal(queries.length, ranks.length)
  const gen = prepare({ pool: read(join(dir, 'projection.json')).candidates }, () => true)
  const pos = new Map(gen.eligible.map((c, i) => [c.ref, i]))
  return queries.map((row, i) => {
    const { arms, supported, abstain } = ranks[i]
    assert.equal(ranks[i].i, i)
    const { lora, assisted } = results[i]
    assert.equal(results[i].i, i)
    const hard = gen.constraints(row.query)
    assert.equal(hard.pins.length, 0)
    assert(!row.target || pos.has(row.target))
    const project = (arm, useFocus, block) => {
      const raw = block ? [] : arms[arm].top.map(i => gen.eligible[i].ref)
      const chosen = useFocus ? assist(gen.eligible, row.query, raw, ref => pos.has(ref)).chosen : raw
      try {
        const packed = deliver(gen.hits, hard, chosen, 1600, 8)
        return { refs: packed.refs.map(ref => pos.get(ref)), hit: packed.refs.includes(row.target) }
      } catch (e) {
        if (!['mandatory_exceeds_limit', 'mandatory_over_budget'].includes(e.message)) throw e
        return { refs: [], hit: false, fallback: e.message }
      }
    }
    const noFocus = project('rrf', false, abstain || !supported)
    const full = project('rrf', true, abstain || !supported)
    if (!lora.fallback) {
      assert.equal(lora.raw, arms.head.rank, 'LoRA parity row ' + i)
      assert.equal(lora.abstain, abstain)
    }
    if (!assisted.fallback) {
      assert.equal(assisted.raw, arms.rrf.rank, 'RRF parity row ' + i)
      assert.equal(assisted.abstain, abstain || !supported)
    }
    if (assisted.retry) {
      const retry = retryTarget(gen.eligible, row.query)
      assert(abstain && retry && !full.refs.length)
      const { rank, abstain: rejected } = assisted.retry
      if (!rejected && rank >= 1 && rank <= 3) {
        const packed = deliver(gen.hits, hard, [retry.ref], 1600, 8)
        full.refs = packed.refs.map(ref => pos.get(ref))
      }
    }
    assert.equal(assisted.fallback, full.fallback)
    assert.deepEqual(assisted.refs, full.refs, 'delivery parity row ' + i)
    return { ...row, arms, lora, assisted, noFocus: noFocus.hit, supported, abstain }
  })
}

function summary(rows) {
  const stages = {}
  const effects = {}
  for (const arm of Object.keys(rows[0].arms)) {
    const ranks = rows.map(r => r.arms[arm].rank).filter(Boolean)
    stages[arm] = { top1: count(ranks, r => r === 1), top3: count(ranks, r => r <= 3),
      top10: count(ranks, r => r <= 10),
      mrr: ranks.length ? rnd(ranks.reduce((v, n) => v + 1 / n, 0) / ranks.length) : null }
  }
  for (const mode of ['lora', 'assisted']) {
    const m = rows.map(r => r[mode])
    const ms = m.map(r => r.ms).sort((a, b) => a - b)
    const percentile = p => rnd(ms[Math.ceil(ms.length * p) - 1])
    effects[mode] = { returned: count(m, r => r.refs.length), hit: count(m, r => r.rank),
      top3: count(m, r => r.rank && r.rank <= 3), abstain: count(m, r => r.abstain),
      fallback: count(m, r => r.fallback), retries: count(m, r => r.retry),
      confirmed: count(m, r => r.selection === 'confirmed_tool'), trimmed: count(m, r => r.trimmed),
      p50: percentile(.5), p95: percentile(.95), max: percentile(1) }
  }
  return { n: rows.length, targets: new Set(rows.map(r => r.target).filter(Boolean)).size,
    stages, ...effects, gained: count(rows, r => !r.lora.rank && r.assisted.rank),
    lost: count(rows, r => r.lora.rank && !r.assisted.rank), noFocus: count(rows, r => r.noFocus),
    focusGain: count(rows, r => !r.noFocus && r.assisted.rank),
    focusLoss: count(rows, r => r.noFocus && !r.assisted.rank),
    noTerm: count(rows, r => !r.supported), tool: count(rows, r => r.assisted.selection === 'tool') }
}

const [dir, real] = process.argv.slice(2)
const data = load(dir, real)
const report = {}
const seen = new Map()
for (const r of data) {
  if (!r.target) continue
  if (seen.has(r.target)) assert.equal(seen.get(r.target), r.split)
  seen.set(r.target, r.split)
}
for (const split of new Set(data.map(r => r.split))) {
  const rows = data.filter(r => r.split === split)
  report[split] = summary(rows)
  for (const label of ['kind', 'family']) {
    for (const group of new Set(rows.map(r => r[label]))) {
      if (split === 'incident') continue
      report[split + '/' + group] = summary(rows.filter(r => r[label] === group))
    }
  }
}
console.log(JSON.stringify(report, null, 2))
