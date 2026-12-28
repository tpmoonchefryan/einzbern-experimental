// SPDX-License-Identifier: Apache-2.0
import { requireValue } from '../runtime/contract.mjs'
import { decisionReference } from './policy-action.mjs'

const transition = /撤回|撤销|取代|替代|废止|更正|作废|\b(?:withdraw\w*|revok\w*|supersed\w*|replac\w*|corrections?|corrected|obsolete)\b/iu
const named = value => typeof value === 'string' && value.trim() !== ''
const dictionary = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const assignment = /(?:^|[;；\n])\s*(?:object|field|value|recordNumber|recordId|对象|字段|值|记录编号|记录ID)\s*[=:：]/u
const labels = new Map([
  ['对象', 'object'], ['字段', 'field'], ['值', 'value'], ['记录编号', 'recordNumber'],
  ['记录ID', 'recordId'], ['版本', 'version'], ['范围', 'scope'],
])

// Minutes store text. Only project explicit assignments, with no interpretation
// of arbitrary prose, token positions, titles or code prefixes as business data.
function assignments(text) {
  if (text.startsWith('{')) {
    let data
    try {
      data = JSON.parse(text)
    } catch {
      return null
    }
    // JSON.parse keeps the last occurrence of a key. Reject duplicate or
    // deeper keys in this flat envelope instead of silently choosing a value.
    const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/gu)
    const fields = dictionary(data.fields) ? Object.keys(data.fields).length : 0
    if (keys?.length !== Object.keys(data).length + fields) return null
    return data
  }
  if (!/[=:：]/u.test(text)) return null
  const data = Object.create(null)
  for (const part of text.split(/[;；\n]/u)) {
    const pair = /^([^=:：]+)[=:：]\s*(.*)$/u.exec(part.trim())
    if (!pair) return null
    const name = pair[1].trimEnd()
    const key = labels.get(name) ?? name
    if (Object.hasOwn(data, key)) return null
    data[key] = pair[2]
  }
  return data
}

function valueOf(field, value) {
  if (value === null || typeof value === 'string' && !value.trim()) return { field, value, valueState: 'empty' }
  if (typeof value === 'string' || typeof value === 'boolean' ||
    typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) {
    return { field, value, valueState: 'known' }
  }
  return { field, value: null, valueState: 'unknown' }
}

export function businessData(text) {
  const data = assignments(text.trim())
  const { object, field, value, fields, recordNumber, recordId, scope, version } = data ?? {}
  const result = {
    object: named(object) ? object : null,
    recordNumber: recordNumber != null && recordId != null && recordNumber !== recordId
      ? null : valueOf(null, recordNumber ?? recordId).value,
    businessVersion: valueOf(null, version).value,
    scope: named(scope) ? scope : null,
    fields: [],
  }
  if (!data || !result.object) return result
  if (dictionary(fields) && field === undefined && value === undefined) {
    result.fields = Object.entries(fields).filter(([key]) => named(key)).map(([key, v]) => valueOf(key, v))
  } else if (named(field) && fields === undefined) {
    result.fields.push(valueOf(field, value))
  }
  return result
}

export function unverifiedRelation(row) {
  return transition.test(row.text) &&
    !row.relations?.some(edge => ['supersedes', 'supersededBy', 'declaredIn'].includes(edge.type))
}

/**
 * Project one row from projectKnowledge or a generation at its verified head.
 * The record id, its external key, the native decision number and a number
 * quoted inside the decision are separate. Never persist the derived fields.
 */
export function decisionView(row, header) {
  const address = decisionReference(row?.ref)
  requireValue(row?.kind === 'minutes' && address &&
    named(row.revision) && named(row.text), 'invalid_decision')
  const { workspaceId, headEventHash, version = null, at = null } = header
  requireValue(named(workspaceId) && named(headEventHash) &&
    row.source?.workspaceId === workspaceId && row.source.ref === row.ref &&
    (row.headEventHash === undefined || row.headEventHash === headEventHash), 'snapshot_changed')
  const relations = structuredClone(row.relations ?? [])
  const data = businessData(row.text)
  const valueState = data.fields.length > 1 ? 'multiple' : data.fields[0]?.valueState ?? 'unknown'
  return {
    ref: row.ref, recordId: address.id, externalKey: row.key === address.id ? null : row.key ?? null,
    number: address.number, revision: row.revision, workspaceId, headEventHash, version, at,
    source: structuredClone(row.source), projectIds: [...(row.projectIds ?? [])],
    targetProjects: structuredClone(row.targetProjects ?? []), conditions: structuredClone(row.conditions ?? []),
    time: structuredClone(row.time ?? {}), status: row.status ?? 'unknown',
    successor: row.successor ?? null, relations,
    text: row.text, ...data, valueState,
    structured: /^\s*\{/u.test(row.text) || assignment.test(row.text),
    unverifiedRelation: unverifiedRelation(row),
  }
}
