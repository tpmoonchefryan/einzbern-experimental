import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fixtures, predict } from '../runtime/antigravity.mjs'
import { Resident } from '../runtime/resident.mjs'
import { replay } from '../policies/replay.mjs'
import { scoreFixtures } from './score.mjs'

const run = process.env.EMX_RUN
assert.ok(run, 'EMX_RUN is required')
const scratch = mkdtempDisposableSync(join(tmpdir(), 'emx-cpu-test-'))
const cache = join(scratch.path, 'index.sqlite')
const runtime = new Resident(run, { cache })
const report = {}
try {
  for (const slot of ['R', 'W', 'T']) {
    const truth = await fixtures(run, slot)
    const reference = await predict(run, truth)
    const model = runtime.model(slot, 'hybrid')
    const results = await Promise.all(truth.map(row => model.infer(row)))
    for (const [i, response] of results.entries()) {
      const original = reference[i]
      assert.equal(response.abstain, original.abstain)
      assert.equal(response.action, original.action)
      if (slot === 'T') continue
      assert.deepEqual(response.conformal_selected_refs, original.conformal_selected_refs)
      assert.deepEqual(response.ranked.map(hit => hit.ref), original.ranked.map(hit => hit.ref))
      for (const [j, item] of response.ranked.entries()) {
        assert.ok(Math.abs(item.score - original.ranked[j].score) < 0.002, 'hybrid score drift')
        assert.ok(!('relation_pred' in item), 'W relations must not leave the worker')
      }
    }
    report[slot] = { matched: truth.length }
    if (slot === 'T') {
      assert.deepEqual(results.map(item => item.event_count), [1, 2])
      continue
    }
    const pure = runtime.model(slot, 'lora')
    const raw = await Promise.all(truth.map(row => pure.infer(row)))
    assert.ok(raw.every(row => row.encoded === 0))
    const ranksOnly = truth.map(({ expected_relation, ...row }) => row)
    report[slot].pure = scoreFixtures(ranksOnly, raw, pure.bundle_id).summary
    const again = await pure.infer(truth[0])
    assert.equal(again.encoded, 0)
    const revised = structuredClone(truth[0])
    revised.candidates[0].revision += '-new'
    assert.equal((await pure.infer(revised)).encoded, 1)
    const changed = structuredClone(revised)
    changed.candidates[0].text += ' revision'
    assert.equal((await pure.infer(changed)).encoded, 1)
    const other = await runtime.model(slot, 'lora', { scope: 'another-project' }).infer(truth[0])
    assert.equal(other.encoded, truth[0].candidates.length)
    if (slot !== 'R') continue
    const alternate = runtime.model('R', 'hybrid', { version: 'r1' })
    const switched = await alternate.infer(truth[0])
    assert.equal(switched.encoded, 0)
    assert.notEqual(switched.bundle_id, results[0].bundle_id)
    const rollback = await model.infer(truth[0])
    assert.deepEqual(rollback.ranked, results[0].ranked)
    report.R.profile_rollback = 'r2-r1-r2'
    const sample = { ...truth[3], guard: { snapshot: 'qa', review: 'fixture-cleared', mandatory: [] } }
    for (const selection of ['confidence', 'ranked']) {
      const output = await replay(sample, { mode: 'hybrid', model, selection, limit: 2 })
      assert.equal(output.trace.fallback, null)
      report.R[selection] = output.result.refs
    }
    assert.deepEqual(report.R.ranked, sample.expected_top2)
    assert.equal(report.R.confidence.length, 1)
    const timed = new Resident(run, { timeoutMs: 1 })
    try {
      const fallback = await replay(sample, { mode: 'lora', model: timed.model('R', 'lora') })
      assert.equal(fallback.trace.fallback, 'inference_timeout')
      assert.deepEqual(fallback.result, (await replay(sample)).result)
    } finally {
      timed.close()
    }
    const times = []
    for (let n = 0; n < 20; n++) {
      const start = performance.now()
      await pure.infer(truth[0])
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    report.R.warm_three_candidates_ms = { n: times.length, p50: times[9], p95: times[18] }
  }
  runtime.close()
  const restart = new Resident(run, { cache })
  try {
    const sample = (await fixtures(run, 'R'))[0]
    const restored = await restart.model('R', 'lora').infer(sample)
    assert.equal(restored.encoded, 0)
    report.restart = 'index_reused'
    const db = new DatabaseSync(cache)
    try {
      db.exec('UPDATE embeddings SET digest = NULL')
    } finally {
      db.close()
    }
    const damaged = await replay({ ...sample, guard: { review: 'fixture-cleared', snapshot: 'qa', mandatory: [] } },
      { mode: 'lora', model: restart.model('R', 'lora') })
    assert.equal(damaged.trace.fallback, 'index_corrupt')
    assert.equal(damaged.trace.applied_mode, 'rules')
    report.corrupt_index = 'fell_back_to_rules'
  } finally {
    restart.close()
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  runtime.close()
  scratch.remove()
}
