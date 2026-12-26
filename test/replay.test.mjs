import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { replay } from '../policies/replay.mjs'
import { ReplayError } from '../runtime/contract.mjs'
import { predict } from '../runtime/antigravity.mjs'

const demo = JSON.parse(readFileSync(new URL('../examples/recall.ndjson', import.meta.url), 'utf8'))
const alternative = { ref: 'log#D1', revision: 'r1', score: 0.9 }

function prediction(request, changes = {}) {
  return {
    trace_id: request.trace_id, slot: request.slot, bundle_id: 'test', reason_code: 'TEST',
    elapsed_ms: 2, abstain: false, ranked: [alternative], ...changes,
  }
}

function adapter(changes = {}) {
  return { bundle_id: 'test', infer: request => prediction(request, changes) }
}

test('rules use real E recall, and both the model pool and trace respect the isolation boundary', async () => {
  const input = { ...demo, expected_top1: 'do-not-send', case_tag: 'do-not-send' }
  const control = await replay(input)
  assert.deepEqual(control.result.refs, ['current#D2'])
  const model = {
    bundle_id: 'test',
    infer(request) {
      assert.deepEqual(request.candidates.map(c => c.ref), ['current#D2', 'log#D1'])
      assert.equal('guard' in request, false)
      assert.equal('expected_top1' in request, false)
      assert.equal('case_tag' in request, false)
      return prediction(request)
    },
  }
  const shadow = await replay(input, { mode: 'shadow', model })
  assert.deepEqual(shadow.result, control.result)
  assert.deepEqual(shadow.trace.model.result.refs, ['log#D1'])
  assert.deepEqual(shadow.mandatory, ['scope#D1'])
  assert.equal(shadow.trace.pool.find(c => c.ref === 'old#D1').role, 'excluded')
  assert.equal(shadow.trace.ack, 'unknown')
  const encoded = JSON.stringify(shadow.trace)
  for (const value of [input.input_text, ...input.candidates.map(c => c.text)]) {
    assert.equal(encoded.includes(value), false)
  }
})

test('hybrid can choose an eligible ref outside the rule selection and rules immediately restores control', async () => {
  const switched = await replay(demo, { mode: 'hybrid', model: adapter() })
  assert.deepEqual(switched.result.refs, ['log#D1'])
  assert.equal(switched.trace.applied_mode, 'hybrid')
  const restored = await replay(demo, { model: { infer() { assert.fail('rules called a model') } } })
  assert.deepEqual(restored.result.refs, ['current#D2'])
})

test('abstention, empty confidence sets and zero budget cannot remove a mandatory ref', async () => {
  for (const changes of [{ abstain: true }, { conformal_selected_refs: [], packed_refs_skip_to_fit: ['log#D1'] }]) {
    const output = await replay(demo, { mode: 'hybrid', model: adapter(changes) })
    assert.deepEqual(output.result.refs, [])
    assert.deepEqual(output.mandatory, ['scope#D1'])
  }
  const output = await replay(demo, { budget: 0 })
  assert.deepEqual(output.result.refs, [])
  assert.deepEqual(output.mandatory, ['scope#D1'])
})

test('failed governance, missing pins and ambiguous snapshots never reach inference or rule fallback', async () => {
  const model = { infer() { assert.fail('called with unresolved review') } }
  const changed = structuredClone(demo)
  changed.candidates[0].status = 'withdrawn'
  await assert.rejects(replay(changed, { mode: 'hybrid', model }), /unresolved_mandatory/)
  await assert.rejects(replay({ ...demo, guard: { review: 'pending' } }), /unresolved_review/)
  const copy = { ...demo.candidates[2], revision: 'r3' }
  await assert.rejects(replay({ ...demo, candidates: [...demo.candidates, copy] }), /ambiguous_ref/)
})

test('untrusted ranks, bundle mismatch and malformed scores are visible rule fallbacks', async () => {
  const invalid = [
    [{ trace_id: 'other' }, 'request_mismatch'],
    [{ slot: 'T' }, 'request_mismatch'],
    [{ bundle_id: 'other' }, 'bundle_mismatch'],
    [{ ranked: [{ ...alternative, revision: 'r0' }] }, 'unknown_ref_or_revision'],
    [{ ranked: [{ ...alternative, ref: 'old#D1' }] }, 'unknown_ref_or_revision'],
    [{ ranked: [{ ...alternative, ref: 'invented' }] }, 'unknown_ref_or_revision'],
    [{ ranked: [alternative, alternative] }, 'duplicate_prediction'],
    [{ ranked: [{ ...alternative, score: NaN }] }, 'invalid_score'],
    [{ conformal_selected_refs: ['current#D2'] }, 'invalid_selection'],
  ]
  for (const [changes, reason] of invalid) {
    const result = await replay(demo, { mode: 'hybrid', model: adapter(changes) })
    assert.equal(result.trace.fallback, reason)
    assert.equal(result.trace.applied_mode, 'rules')
    assert.deepEqual(result.result.refs, ['current#D2'])
  }
})

test('timeouts fall back, but internal programming errors surface', async () => {
  const model = { bundle_id: 'test', infer() { throw new ReplayError('inference_timeout') } }
  const result = await replay(demo, { mode: 'hybrid', model })
  assert.equal(result.trace.fallback, 'inference_timeout')
  assert.deepEqual(result.result.refs, ['current#D2'])
  const fault = { infer() { throw new TypeError('unexpected') } }
  await assert.rejects(replay(demo, { mode: 'shadow', model: fault }), /unexpected/)
})

test('W offers at most three refs and never propagates a relation as a write instruction', async () => {
  const candidates = [1, 2, 3, 4].map(i => ({ ref: 'm' + i, revision: 'r1', text: '文本', status: 'valid' }))
  const ranked = candidates.map(({ ref, revision }) => ({ ref, revision, score: 1, relation_pred: 'supersede' }))
  const input = { ...demo, slot: 'W', candidates, guard: { ...demo.guard, mandatory: [] } }
  const output = await replay(input, { mode: 'hybrid', model: adapter({ ranked }) })
  assert.deepEqual(output.result, { suggestions: ['m1', 'm2', 'm3'] })
  assert.equal(JSON.stringify(output).includes('supersede'), false)
  const silent = await replay(input, { mode: 'hybrid', model: adapter({ ranked, abstain: true }) })
  assert.deepEqual(silent.result.suggestions, [])
})

test('T never emits a live reminder', async () => {
  const event_features = {
    host: 'codex', turn_idx: 1, turns_since_last_recall: 0, prev_tool_error: true,
    error_streak: 1, already_shown_count: 0, has_recall_output: false, new_min_ids_in_output: 0,
  }
  const input = { ...demo, slot: 'T', event_features }
  const model = adapter({ action: 'now' })
  const shadow = await replay(input, { mode: 'shadow', model })
  assert.equal(shadow.trace.model.result.action, 'now')
  assert.equal(shadow.result.action, 'silent')
  await assert.rejects(replay(input, { mode: 'hybrid', model }), /timing_is_shadow_only/)
})

test('batch input rejects an embedding cache collision before loading the model', async () => {
  const changed = structuredClone(demo)
  changed.trace_id = 'another'
  changed.candidates[0].text = 'changed without revision'
  await assert.rejects(predict('unused', [demo, changed]), /revision_conflict/)
})

test('CLI handles a missing artifact directory and does not treat hybrid output as pure LoRA', () => {
  const cli = fileURLToPath(new URL('../hosts/replay.mjs', import.meta.url))
  for (const [mode, reason] of [['hybrid', 'runtime_io_error'], ['lora', 'pure_lora_unavailable']]) {
    const proc = spawnSync(process.execPath, [cli, '--mode', mode, '--run', 'absent'], { encoding: 'utf8' })
    assert.equal(proc.status, 0, proc.stderr)
    const output = JSON.parse(proc.stdout)
    assert.equal(output.trace.fallback, reason)
    assert.deepEqual(output.result.refs, ['current#D2'])
  }
})
