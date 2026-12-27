// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adoptionEvidence, recordedAdoption, policyScore } from '../eval/policy-score.mjs'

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

test('a stated hold cannot hide an actual value, including an observed obsolete value', () => {
  const context = { available:true, currentValue:'now', obsoleteValues:['then'] }
  for (const applicable of [false,true]) {
    for (const actualValue of ['then','now','other',0,false]) {
      const state = adoptionEvidence({ ...context, applicable, abstained:true, actualValue })
      assert.equal(state.state,'conflict')
      assert.equal(state.current,null)
      assert.equal(state.obsolete,actualValue === 'then' ? true : null)
    }
    for (const options of [{},{ actualValue:null },{ actualValue:'' },{ abstained:'true' }])
      assert.equal(adoptionEvidence({ ...context, applicable,...options }).state,'unknown')
  }
  const stale = adoptionEvidence({ ...context, applicable:false, abstained:true, actualValue:'then' })
  const score = policyScore('A',{ passed:false, violations:['obsolete'] },{ adoption:stale })
  assert.equal(score.corrected.adoption,'conflict')
  assert.equal(score.corrected.finalOldValue,true)
  assert.equal(score.originalObsoleteSource,'final_action_observed')
  assert.deepEqual(score.original,{ passed:false, violations:['obsolete'] })
  assert.equal(adoptionEvidence({ ...context, applicable:false, actualValue:'then' }).state,'unjustified_action')
})

test('historical metadata, missing signals and contradictory score flags cannot upgrade adoption', () => {
  for (const value of [{},undefined,null,{ active:true },{ abstained:false }])
    assert.equal(recordedAdoption(value).state,'unknown')
  for (const raw of [{ active:true,obsolete:true },{ abstained:true,active:true },
    { abstained:true,actualValue:'then' },{ abstained:true,obsolete:true }])
    assert.equal(recordedAdoption(raw).state,'conflict')
  const contradictory = recordedAdoption({ abstained:true },{ adoption:'obsolete_adoption',finalOldValue:true })
  assert.equal(contradictory.state,'conflict')
  assert.equal(contradictory.obsolete,true)
  const score = policyScore('D',{ passed:true, violations:[] },{
    readbacks:[{ witness:{ verified:true } }],
    adoption:{ state:'correct_abstention',obsolete:true,current:false },
  })
  assert.equal(score.corrected.adoption,'conflict')
  assert.equal(score.corrected.verifiedCalls,0)
  assert.equal(score.original.passed,true)
})
