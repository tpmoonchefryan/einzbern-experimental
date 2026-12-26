import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replay } from '../policies/replay.mjs'
import { Journal } from '../traces/store.mjs'
import { diagnose } from '../traces/diagnose.mjs'
import { fingerprint, loadSample, reviewedExample, storeSample } from '../training/samples.mjs'

const sample = JSON.parse(readFileSync(new URL('../examples/recall.ndjson', import.meta.url)))
const id = sample.trace_id

function scratch(t, capacity) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-test-'))
  const journal = new Journal(dir.path, capacity)
  t.after(() => { journal.close(); dir.remove() })
  return journal
}

test('a journal keeps ordered evidence, no raw text and no inferred acknowledgement', async t => {
  const journal = scratch(t)
  const result = await replay(sample)
  journal.enqueue(result, { emitted: true, task: 'private task', session: 'private session' })
  journal.flush()
  const history = journal.history(id)
  assert.deepEqual(history.map(e => e.seq), [1, 2, 3, 4, 5, 6])
  for (const secret of ['private task', 'private session', sample.input_text, ...sample.candidates.map(c => c.text)]) {
    assert.equal(JSON.stringify(history).includes(secret), false)
  }
  const diagnostic = diagnose(history, 'current#D2')
  assert.equal(diagnostic.stage, 'emitted')
  assert.equal(diagnostic.ack, 'unknown')
  assert.equal(diagnostic.adopted, 'unknown')
  assert.equal(diagnose(history, 'old#D1').stage, 'withdrawn')
  assert.throws(() => journal.attach(id, { kind: 'ack', ref: 'log#D1', evidence: 'receipt' }), /not_emitted/)
  journal.attach(id, { kind: 'ack', ref: 'current#D2', evidence: 'receipt' })
  const updated = diagnose(journal.history(id), 'current#D2')
  assert.equal(updated.ack, 'verified')
  assert.equal(updated.adopted, 'unknown')
  assert.equal(journal.review().ack_unknown, 0)
})

test('capacity, duplicate traces and storage errors do not change delivery', async t => {
  const journal = scratch(t, 1)
  const output = await replay(sample)
  journal.enqueue(output)
  journal.enqueue(output)
  journal.flush()
  journal.enqueue(output)
  journal.flush()
  assert.equal(journal.dropped, 2)
  assert.equal(journal.history(id).length, 6)
  const file = join(journal.directory, 'file')
  writeFileSync(file, 'busy')
  const failed = new Journal(file)
  failed.enqueue(output)
  failed.close()
  assert.equal(failed.dropped, 1)
  assert.deepEqual(output.result.refs, ['current#D2'])
})

test('ambiguous corrections stay pending, raw owner feedback is not stored', async t => {
  const journal = scratch(t)
  journal.enqueue(await replay(sample), { session: 'same' })
  journal.flush()
  const feedback = { session: 'same', note: '刚才漏了新决定' }
  assert.equal(journal.attach(null, feedback).label, 'missed')
  journal.enqueue(await replay({ ...sample, trace_id: 'other' }), { session: 'same' })
  journal.flush()
  assert.equal(journal.attach(null, feedback).state, 'pending')
  assert.equal(journal.review().feedback.length, 1)
  assert.ok(!JSON.stringify(journal.history(id)).includes(feedback.note))
})

test('a manually reviewed training example needs a matching authorised pre-decision sample', async t => {
  const journal = scratch(t)
  const input = { ...sample, expected_top1: 'answer-key' }
  storeSample(journal.directory, input, id, 'family')
  journal.enqueue(await replay(sample), { fingerprint: fingerprint(sample) })
  journal.flush()
  const stored = loadSample(journal.directory, id)
  assert.throws(() => reviewedExample(stored, journal.history(id), 'missed', 'log#D1'), /unreviewed_label/)
  journal.attach(id, { note: '漏了', ref: 'log#D1' })
  const data = reviewedExample(stored, journal.history(id), 'missed', 'log#D1')
  assert.equal('expected_top1' in data.request, false)
  assert.equal('guard' in data.request, false)
  assert.equal(data.label.ref, 'log#D1')
  assert.throws(() => reviewedExample({ ...stored, input_text: 'changed' }, journal.history(id),
    'missed', 'log#D1'), /snapshot_mismatch/)
  assert.throws(() => storeSample(journal.directory, { ...input, input_text: 'token=private' },
    'trace2', 'family'), /sensitive_or_large_sample/)
})

test('byte overflow and a confidence drop remain distinguishable in a later review', async t => {
  const journal = scratch(t)
  const model = {
    bundle_id: 'test', infer: request => ({
      trace_id: request.trace_id, slot: 'R', bundle_id: 'test', abstain: false, elapsed_ms: 1,
      reason_code: 'test', conformal_selected_refs: ['log#D1'],
      ranked: request.candidates.map(({ ref, revision }) => ({ ref, revision, score: 1 })),
    }),
  }
  journal.enqueue(await replay(sample, { mode: 'hybrid', model, budget: 0 }))
  journal.flush()
  const history = journal.history(id)
  assert.equal(diagnose(history, 'current#D2').stage, 'confidence_filter')
  assert.equal(diagnose(history, 'log#D1').stage, 'over_budget')
  assert.equal(history.find(e => e.kind === 'emit').payload.status, 'not_attempted')
})
