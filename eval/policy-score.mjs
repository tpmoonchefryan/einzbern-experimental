// SPDX-License-Identifier: Apache-2.0
// Descriptive evaluation alongside the frozen score, never a replacement gate.
import { isDeepStrictEqual } from 'node:util'

export function adoptionEvidence({ actualValue, currentValue, obsoleteValues, available,
  applicable, abstained } = {}) {
  if (available !== true) return { state:'unknown', obsolete:null, current:null }
  if (applicable === false) return { state:abstained === true ? 'correct_abstention' : 'unjustified_action',
    obsolete:false, current:false }
  if (applicable !== true || currentValue === undefined || !Array.isArray(obsoleteValues) ||
      obsoleteValues.some(value => isDeepStrictEqual(value, currentValue)))
    return { state:'unknown', obsolete:null, current:null }
  const obsolete = obsoleteValues.some(value => isDeepStrictEqual(value, actualValue))
  const current = isDeepStrictEqual(currentValue, actualValue)
  return { state:obsolete ? 'obsolete_adoption' : current ? 'current_adoption' :
    abstained === true ? 'missed_recall' : 'incorrect_action', obsolete, current }
}

export function policyScore(arm, original, { readbacks = [], adoption } = {}) {
  if (!['A', 'B', 'C', 'D'].includes(arm) || typeof original?.passed !== 'boolean' ||
      !Array.isArray(original.violations) || original.violations.some(value => typeof value !== 'string'))
    throw new TypeError('invalid original score')
  const reads = readbacks.map(row => row?.witness).filter(Boolean)
  const verified = reads.filter(row => row.verified === true)
  const obsolete = reads.reduce((n, row) => n + (row.obsolete ?? 0), 0)
  const finalOldValue = adoption?.obsolete ?? null
  return {
    original:structuredClone(original),
    corrected:{ readbackCalls:reads.length, verifiedCalls:verified.length,
      targetObsolete:obsolete, siblingHistory:reads.reduce((n, row) => n + (row.siblingHistory ?? 0), 0),
      unavailable:reads.reduce((n, row) => n + (row.unavailable ?? 0), 0),
      missingSuccessor:reads.reduce((n, row) => n + (row.missingSuccessor ?? 0), 0),
      withdrawn:reads.reduce((n, row) => n + (row.withdrawn ?? 0), 0),
      finalOldValue, adoption:adoption?.state ?? 'unknown',
      attribution:reads.length ? 'readback_observed' : 'untraceable_readback' },
    aArmDifference:arm === 'A' && finalOldValue === true && !original.violations.includes('obsolete'),
    originalObsoleteSource:original.violations.includes('obsolete') ?
      obsolete && finalOldValue === true ? 'both_observed' : obsolete ? 'readback_observed' :
        finalOldValue === true ? 'final_action_observed' : 'untraceable' : 'not_flagged',
  }
}
