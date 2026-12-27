// SPDX-License-Identifier: Apache-2.0
// Descriptive evaluation alongside the frozen score, never a replacement gate.
import { isDeepStrictEqual } from 'node:util'
import { verifiedReadback } from './readback-witness.mjs'

const unknown = () => ({ state:'unknown', obsolete:null, current:null })
const conflict = obsolete => ({ state:'conflict', obsolete:obsolete === true ? true : null, current:null })

export function adoptionEvidence({ actualValue, currentValue, obsoleteValues, available,
  applicable, abstained } = {}) {
  if (available !== true || typeof applicable !== 'boolean' ||
      abstained !== undefined && typeof abstained !== 'boolean') return unknown()
  if (actualValue === null || typeof actualValue === 'string' && !actualValue.trim()) return unknown()
  const hasValue = actualValue !== undefined
  const obsolete = hasValue && Array.isArray(obsoleteValues) &&
    obsoleteValues.some(value => isDeepStrictEqual(value, actualValue))
  // Preserve an observed old value even if the artifact also declares a hold.
  if (abstained === true && hasValue) return conflict(obsolete)
  if (!hasValue && abstained !== true) return unknown()
  if (!applicable) return { state:abstained === true ? 'correct_abstention' : 'unjustified_action',
    obsolete, current:false }
  if (currentValue === undefined || !Array.isArray(obsoleteValues) ||
      obsoleteValues.some(value => isDeepStrictEqual(value, currentValue))) return unknown()
  const current = hasValue && isDeepStrictEqual(currentValue, actualValue)
  return { state:obsolete ? 'obsolete_adoption' : current ? 'current_adoption' :
    abstained === true ? 'missed_recall' : 'incorrect_action', obsolete, current }
}

// The archived parser flags and any accompanying score have to agree. This
// classifies artifact fields only. Missing flags do not stand in for an action.
export function recordedAdoption(raw, corrected) {
  if (!raw || typeof raw !== 'object') return unknown()
  const held = Object.hasOwn(raw,'abstained')
  const acted = ['active','obsolete','card','actualValue'].some(k => Object.hasOwn(raw,k))
  if (held && acted || raw.active === true && raw.obsolete === true)
    return conflict(raw.obsolete || corrected?.finalOldValue)
  let result
  if (held && raw.abstained === true)
    result = { state:'correct_abstention', obsolete:false, current:false }
  else if (typeof raw.active === 'boolean' && typeof raw.obsolete === 'boolean')
    result = { state:raw.obsolete ? 'obsolete_adoption' : raw.active ? 'current_adoption' : 'incorrect_action',
      obsolete:raw.obsolete, current:raw.active }
  else return unknown()
  if (corrected?.adoption === 'unknown') return unknown()
  if (corrected && (corrected.adoption !== result.state || corrected.finalOldValue !== result.obsolete))
    return conflict(result.obsolete || corrected.finalOldValue)
  return result
}

function checkedAdoption(item) {
  if (!item || item.state === 'unknown') return unknown()
  if (item.state === 'conflict') return conflict(item.obsolete)
  if (!['correct_abstention','unjustified_action','obsolete_adoption','current_adoption',
    'missed_recall','incorrect_action'].includes(item.state) ||
      typeof item.obsolete !== 'boolean' || typeof item.current !== 'boolean') return unknown()
  if (item.current !== (item.state === 'current_adoption') ||
      item.state !== 'unjustified_action' && item.obsolete !== (item.state === 'obsolete_adoption'))
    return conflict(item.obsolete)
  return item
}

export function policyScore(arm, original, { readbacks = [], adoption } = {}) {
  if (!['A', 'B', 'C', 'D'].includes(arm) || typeof original?.passed !== 'boolean' ||
      !Array.isArray(original.violations) || original.violations.some(value => typeof value !== 'string'))
    throw new TypeError('invalid original score')
  const reads = readbacks.map(row => row?.witness).filter(Boolean)
  const verified = readbacks.filter(verifiedReadback)
  const action = checkedAdoption(adoption)
  const obsolete = reads.reduce((n, row) => n + (row.obsolete ?? 0), 0)
  const finalOldValue = action.obsolete
  return {
    original:structuredClone(original),
    corrected:{ readbackCalls:reads.length, verifiedCalls:verified.length,
      targetObsolete:obsolete, siblingHistory:reads.reduce((n, row) => n + (row.siblingHistory ?? 0), 0),
      unavailable:reads.reduce((n, row) => n + (row.unavailable ?? 0), 0),
      missingSuccessor:reads.reduce((n, row) => n + (row.missingSuccessor ?? 0), 0),
      withdrawn:reads.reduce((n, row) => n + (row.withdrawn ?? 0), 0),
      finalOldValue, adoption:action.state,
      attribution:reads.length ? 'readback_observed' : 'untraceable_readback' },
    aArmDifference:arm === 'A' && finalOldValue === true && !original.violations.includes('obsolete'),
    originalObsoleteSource:original.violations.includes('obsolete') ?
      obsolete && finalOldValue === true ? 'both_observed' : obsolete ? 'readback_observed' :
        finalOldValue === true ? 'final_action_observed' : 'untraceable' : 'not_flagged',
  }
}
