import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreFixtures } from '../eval/score.mjs'

const fixture = {
  slot: 'W', trace_id: 'coexist', expected_top1: 'c', expected_abstain: false,
  expected_relation: { c: 'coexist_related' }, candidates: [{ ref: 'c', revision: 'r1' }],
}
const item = { ref: 'c', revision: 'r1', score: 1 }
const output = {
  slot: 'W', trace_id: 'coexist', bundle_id: 'w', elapsed_ms: 1, abstain: false, reason_code: 'test',
}
const score = (entry, fields = {}) => scoreFixtures([fixture], [{ ...output, ranked: [entry], ...fields }], 'w')

test('a good rank and abstention cannot hide a wrong relation', () => {
  for (const relation_pred of ['supersede', 'unrelated']) {
    const result = score({ ...item, relation_pred })
    assert.deepEqual(result.cases[0].checks, { ranking: true, abstention: true, relation: false })
    assert.equal(result.summary.all.passed, 0)
  }
  assert.equal(score({ ...item, relation_pred: 'coexist_related' }).summary.all.passed, 1)
})

test('missing relations count as missing, and the mismatched alias cannot become a negative prediction', () => {
  assert.deepEqual(score(item).summary.relation, { passed: 0, total: 1, missing: 1 })
  assert.throws(() => score({ ...item, pred_relation: 'supersede' }), /invalid_relation/)
  assert.throws(() => score({ ...item, relation_pred: 'coexist' }), /invalid_relation/)
  assert.throws(() => score({ ...item, revision: 'r0' }), /unknown_ref_or_revision/)
})

test('an unexpected abstention fails even if a latent relation was right', () => {
  const report = score({ ...item, relation_pred: 'coexist_related' }, { abstain: true })
  assert.equal(report.summary.relation.passed, 1)
  assert.equal(report.summary.abstention.passed, 0)
  assert.equal(report.summary.all.passed, 0)
})

test('a missing case does not produce a smaller passing denominator', () => {
  assert.throws(() => scoreFixtures([fixture], [], 'w'), /output_count_mismatch/)
})
