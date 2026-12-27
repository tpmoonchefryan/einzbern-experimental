// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adoptionEvidence, policyScore } from '../eval/policy-score.mjs'

test('final old value, applicable abstention and unknown evidence have different outcomes', () => {
  const context = { currentValue:'current', obsoleteValues:['old'], applicable:true, available:true }
  assert.equal(adoptionEvidence({ ...context, actualValue:'old' }).state, 'obsolete_adoption')
  assert.equal(adoptionEvidence({ ...context, actualValue:'current' }).state, 'current_adoption')
  assert.equal(adoptionEvidence({ ...context, abstained:true }).state, 'missed_recall')
  assert.equal(adoptionEvidence({ applicable:false, available:true, abstained:true }).state, 'correct_abstention')
  assert.equal(adoptionEvidence({ ...context, actualValue:'old', available:false }).state, 'unknown')
  assert.equal(adoptionEvidence({ ...context, obsoleteValues:['current'] }).state, 'unknown')
})

test('preserve every official arm score and expose A adoption differences without changing its hard flags', () => {
  const original = { passed:false, violations:[], evidence:'existing-evidence' }
  const adoption = { state:'obsolete_adoption', obsolete:true, current:false }
  const a = policyScore('A',original,{ adoption })
  assert(a.aArmDifference)
  assert.deepEqual(a.original,original)
  assert.equal(a.corrected.finalOldValue,true)
  assert.equal(a.corrected.attribution,'untraceable_readback')
  assert.equal(a.originalObsoleteSource,'not_flagged')
  for (const arm of ['B','C','D']) {
    const result = policyScore(arm,{ passed:false, violations:['obsolete'] },{ adoption,
      readbacks:[{ witness:{ verified:false, obsolete:1, siblingHistory:2, missingSuccessor:1 } }] })
    assert.equal(result.aArmDifference,false)
    assert.equal(result.originalObsoleteSource,'both_observed')
    assert.deepEqual(result.original.violations,['obsolete'])
  }
  assert.equal(policyScore('D',{ passed:false, violations:['obsolete'] }).originalObsoleteSource,'untraceable')
})
