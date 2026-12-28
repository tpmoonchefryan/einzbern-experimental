// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
const root = new URL('../', import.meta.url)
const { projectKnowledge } = await import(new URL('engine/knowledge-view.mjs', root))
const { decisionView } = await import(new URL('engine/current-decision.mjs', root))
const { minutesView } = await import(new URL('.baselines/einzbern/dist/build/packages/core/src/minutes.js', root))
const at = '2026-01-02T00:00:00Z'
const recordedAt = '2026-01-01T00:00:00Z'
const header = { workspaceId: 'workspace:sample', headEventHash: 'sample-head', version: 3, at }
const project = minutes => projectKnowledge({ ...header, head: header.headEventHash, minutes })
const old = { id: 'minutes:a', projectId: 'project:p', externalKey: 'A', recordedAt,
  title: 'Unrelated', linkedWorkIds: [], summary: 'Example', decidedBy: [],
  decisions: [
    JSON.stringify({ object: 'Cabinet', recordId: 'A-11', version: '1.0', scope: 'east',
      fields: { color: 'A-110', count: 0, active: false, remark: '', note: null } }),
    '对象：箱子；字段：编号；值：A-11；记录编号：A-1',
    'This legacy note mentions a number A-01.',
  ] }
const get = (view, ref) => decisionView(view.byRef.get(ref), header)

test('original minutes, all-status ledger and index rebuild yield the same per-decision view', () => {
  const next = { ...old, id: 'minutes:b', recordedAt: at, externalKey: 'B',
    decisions: ['object=Cabinet;field=color;value=A-12;recordId=A-11'],
    declarations: { supersedes: [{ decision: 'minutes:a#D1', by: 'minutes:b#D1' }],
      withdraws: ['minutes:a#D2'], coexists: [] } }
  const minutes = [old, next]
  const before = JSON.stringify(minutes)
  const expanded = minutesView({ minutes, conferenceMinutes: [], conferences: [] }, 'all')
  const index = project(expanded)
  for (const [ref, row] of index.byRef) {
    const original = get(project(minutes), ref)
    assert.deepEqual(original, get(index, ref))
    assert.deepEqual(original, get(project(JSON.parse(before).reverse()), ref))
    assert.equal(original.text, row.text)
  }
  assert.equal(JSON.stringify(minutes), before)
  assert.equal(get(index, 'minutes:a#D1').successor, 'minutes:b#D1')
  assert.equal(get(index, 'minutes:a#D2').successor, null)
  assert.equal(get(index, 'minutes:a#D2').status, 'obsolete')
  assert.equal(get(index, 'minutes:b#D1').recordNumber, 'A-11')
})

test('native identity, textual record number and multiple typed values do not share a slot', () => {
  const row = get(project([old]), 'minutes:a#D1')
  assert.equal(row.recordId, 'minutes:a')
  assert.equal(row.externalKey, 'A')
  assert.equal(row.number, 1)
  assert.equal(row.recordNumber, 'A-11')
  assert.equal(row.object, 'Cabinet')
  assert.equal(row.businessVersion, '1.0')
  assert.equal(row.scope, 'east')
  assert.equal(row.source.ref, row.ref)
  assert.equal(row.source.projectId, 'project:p')
  assert.equal(row.version, header.version)
  assert.equal(row.headEventHash, header.headEventHash)
  assert.deepEqual(row.fields, [
    { field:'color', value:'A-110', valueState:'known' },
    { field:'count', value:0, valueState:'known' },
    { field:'active', value:false, valueState:'known' },
    { field:'remark', value:'', valueState:'empty' },
    { field:'note', value:null, valueState:'empty' },
  ])
  const other = get(project([old]), 'minutes:a#D2')
  assert.equal(other.recordNumber, 'A-1')
  assert.deepEqual(other.fields, [{ field:'编号', value:'A-11', valueState:'known' }])
})

test('missing, ambiguous and obsolete free text receive no inferred value', () => {
  const decisions = [old.decisions[2], 'object=K;field=F;recordId=A-1', 'object=K;field=F;value=a;value=b',
    '{"object":"K","fields":{"F":1,"F":2}}', 'A previous A-1 is superseded by another.',
    'object=K;field=F;value=', '{"object":"K","fields":{"F":9007199254740993}}']
  const view = project([{ ...old, decisions }])
  const many = decisions.map((_, i) => get(view, 'minutes:a#D' + (i + 1)))
  for (const i of [0,2,3,4]) {
    assert.equal(many[i].object, null)
    assert.deepEqual(many[i].fields, [])
    assert.equal(many[i].text, decisions[i])
  }
  assert.equal(many[1].fields[0].valueState, 'unknown')
  assert.equal(many[4].unverifiedRelation, true)
  assert.equal(many[5].fields[0].valueState, 'empty')
  assert.equal(many[6].fields[0].valueState, 'unknown')
})

test('ambiguous native address, mismatched source or head are refused', () => {
  const a = { text:'first', number:1 }
  assert.throws(() => project([{ ...old, decisions: [a, a] }]), /ambiguous_ref/)
  const row = project([old]).byRef.get('minutes:a#D1')
  assert.throws(() => decisionView({ ...row, ref:'minutes:a#D01' }, header), /invalid_decision/)
  assert.throws(() => decisionView({ ...row, headEventHash:'elsewhere' }, header), /snapshot_changed/)
  assert.throws(() => decisionView(row, { ...header, workspaceId:'wrong' }), /snapshot_changed/)
})
