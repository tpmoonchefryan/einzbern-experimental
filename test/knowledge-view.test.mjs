// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { projectKnowledge } from '../engine/knowledge-view.mjs'
import { bindArchivedKnowledgeScope } from '../.baselines/einzbern/dist/build/packages/core/src/knowledge-scope.js'

const before = '2026-01-01T00:00:00Z'
const start = '2026-01-02T00:00:00Z'
const end = '2026-01-03T00:00:00Z'
const context = { workspaceId: 'workspace:demo', head: 'synthetic-head', at: start }
const project = (input, at = start) => projectKnowledge({ ...context, ...input, at })
const active = view => view.candidates.filter(row => row.status === 'valid').map(row => row.ref).sort()

function freezeTree(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeTree)
    Object.freeze(value)
  }
  return value
}

test('same alias retains distinct projects and tools, with independent reverse links', () => {
  const projects = [{ id: 'project:a', name: 'North', aliases: ['ＡＲＣ', '北方'] },
    { id: 'project:b', name: 'South', aliases: ['Arc'] }]
  const tools = [{ id: 'tool:c', name: 'Compiler', aliases: ['ARC'] }]
  const records = [{ ref: 'knowledge:shared', kind: 'card', title: 'Build', text: '共享构建',
    revision: '2', status: 'valid', types: ['experience', 'fact'], entityIds: ['tool:c'],
    projectIds: ['project:a', 'project:b'], sourceReferences: ['docs/build.md'] }]
  const view = project({ projects, tools, records })
  assert.deepEqual([...view.byAlias.get('arc')].sort(), ['project:a', 'project:b', 'tool:c'])
  assert.deepEqual(view.byAlias.get('北方'), ['project:a'])
  assert.equal(view.byAlias.has('missing'), false)
  const row = view.byRef.get('knowledge:shared')
  assert.deepEqual([...row.types].sort(), ['experience', 'fact'])
  assert.deepEqual([...row.projectIds].sort(), ['project:a', 'project:b'])
  assert.ok(row.source.references.includes('docs/build.md'))
  for (const { id } of [...projects, ...tools]) {
    assert.equal(view.byRef.get(id).kind, id.split(':')[0])
    assert.ok(view.byEntity.get(id).includes(row.ref))
    assert.ok([...row.entityIds, ...row.projectIds].includes(id))
  }
})

test('a generic unlabelled record remains addressable without a project', () => {
  const input = { records: [{ ref: 'knowledge:any', title: 'Units', kind: 'card', text: 'μs\n  → ms',
    status: 'valid', key: 'UNITS', revision: '1' }] }
  const view = project(input)
  assert.deepEqual(active(view), ['knowledge:any'])
  const row = view.byRef.get('knowledge:any')
  assert.deepEqual(row.types, [])
  assert.deepEqual(row.projectIds, [])
  assert.equal(row.text, input.records[0].text)
  assert.equal(row.source.workspaceId, context.workspaceId)
  assert.equal(row.source.ref, row.ref)
  assert.deepEqual(project({}).candidates, [])
})

test('event and state use a half-open interval independent of occurrence and recording', () => {
  const input = { records: [{ ref: 'knowledge:window', kind: 'card', title: 'Lease', text: 'Temporary',
    status: 'valid', revision: '1', types: ['event', 'state'], occurredAt: '2025-12-31T12:00:00Z',
    recordedAt: before, validFrom: start, validUntil: end }] }
  const row = project(input).byRef.get('knowledge:window')
  assert.deepEqual([...row.types].sort(), ['event', 'state'])
  assert.equal(row.time.occurredAt, input.records[0].occurredAt)
  assert.equal(row.time.recordedAt, before)
  assert.equal(row.time.validFrom, start)
  assert.equal(row.time.validUntil, end)
  for (const [at, expected] of [[before, []], [start, [row.ref]], ['2026-01-02T23:59:59Z', [row.ref]], [end, []]]) {
    assert.deepEqual(active(project(input, at)), expected, at)
  }
})

test('old minutes reconstruct supersession and withdrawal at the declaring instant without writes', () => {
  const minutes = [
    { id: 'minutes:new', projectId: 'project:a', recordedAt: end, decisions: ['Use version two'],
      declarations: { supersedes: [{ decision: 'minutes:old#D1', by: 'minutes:new#D1' }],
        withdraws: ['minutes:old#D2'] } },
    { id: 'minutes:old', projectId: 'project:a', recordedAt: start, decisions: ['版本一', 'Cancel later'] },
  ]
  const original = JSON.stringify(minutes)
  freezeTree(minutes)
  assert.deepEqual(active(project({ minutes }, before)), [])
  assert.deepEqual(active(project({ minutes }, start)), ['minutes:old#D1', 'minutes:old#D2'])
  const view = project({ minutes }, end)
  assert.deepEqual(active(view), ['minutes:new#D1'])
  const old = view.byRef.get('minutes:old#D1')
  assert.ok(old.types.includes('decision'))
  assert.equal(old.text, '版本一')
  assert.equal(old.successor, 'minutes:new#D1')
  assert.ok(view.incoming.get(old.successor).includes(old.ref))
  assert.equal(view.byRef.get('minutes:old#D2').successor, null)
  assert.deepEqual(view, project({ minutes: JSON.parse(original) }, end))
  assert.equal(JSON.stringify(minutes), original)
})

test('legacy metadata and decision snapshots preserve provenance without reviving archived content', () => {
  const input = freezeTree({
    cards: [{ metadata: { id: 'knowledge:retired', scope: 'workspace', lifecycle: 'retired',
      subject: 'Legacy', summary: 'Archive', snippet: 'Original line', extensions: { supersededBy: 'knowledge:current' },
      sourceReferences: ['notes.md'] } },
    { id: 'knowledge:current', scope: 'workspace', lifecycle: 'active', subject: 'Current',
      summary: 'Corrected', snippet: 'Replacement line' }],
    minutes: [{ id: 'minutes:prior', projectId: 'project:b', recordedAt: before,
      decisions: [{ number: 1, text: 'Withdrawn', status: 'obsolete', supersededBy: null }] }],
  })
  const view = project(input)
  assert.deepEqual(active(view), ['knowledge:current'])
  const row = view.byRef.get('knowledge:retired')
  assert.equal(row.successor, 'knowledge:current')
  assert.ok(row.source.references.includes('notes.md'))
  assert.ok(row.text.includes('Original line'))
  assert.equal(view.byRef.get('minutes:prior#D1').source.projectId, 'project:b')
  assert.deepEqual(project(structuredClone(input)), view)
})

test('invalid identity, time, or contradictory evolution cannot form a usable projection', () => {
  const row = { ref: 'knowledge:one', title: 'One', kind: 'card', text: 'First', status: 'valid', revision: '1' }
  assert.throws(() => project({ records: [row, { ...row, text: 'Second' }] }))
  assert.throws(() => project({ records: [{ ...row, workspaceId: 'workspace:elsewhere' }] }))
  assert.throws(() => project({ records: [{ ...row, validUntil: 'never' }] }))
  assert.throws(() => project({ records: [row] }, 'unknown'))
  const minute = (id, target) => ({ id, recordedAt: before, decisions: ['Decision'],
    declarations: { supersedes: [{ decision: target + '#D1', by: id + '#D1' }], withdraws: [] } })
  assert.throws(() => project({ minutes: [minute('minutes:a', 'minutes:b'), minute('minutes:b', 'minutes:a')] }))
  assert.throws(() => project({ minutes: [minute('minutes:a', 'minutes:b'), minute('minutes:c', 'minutes:b'),
    { id: 'minutes:b', recordedAt: before, decisions: ['Original'] }] }))
})

test('flattened work and decision retain revision, exact quotation and both directions of the link', () => {
  const records = freezeTree([
    { ref: 'work:build', kind: 'work', recordKind: 'Story', state: 'active', status: 'valid',
      key: 'BUILD', revision: '12', title: 'Build', text: 'Build\nRun checks', decidedIn: ['minutes:gate#D1'] },
    { ref: 'minutes:gate#D1', kind: 'minutes', status: 'valid', revision: 'abc', key: 'GATE',
      title: 'Condition', text: '  先检查\nthen build  ', successor: null },
  ])
  const view = project({ records })
  for (const original of records) {
    const row = view.byRef.get(original.ref)
    assert.equal(row.revision, original.revision)
    assert.equal(row.text, original.text)
    assert.equal(row.source.ref, original.ref)
  }
  assert.ok(view.byRef.get('work:build').relations.some(link => link.ref === 'minutes:gate#D1'))
  assert.deepEqual(view.incoming.get('minutes:gate#D1'), ['work:build'])
})

test('legacy freshness includes the final verified instant and expires one nanosecond later', () => {
  const input = { cards: [{ id: 'knowledge:lease', subject: 'Lease', scope: 'workspace', projectId: null,
    freshnessState: 'fresh', lastVerified: before, stalenessPolicy: { maximumAgeDays: 1 } }] }
  assert.deepEqual(active(project(input, '2025-12-31T23:59:59Z')), [])
  assert.deepEqual(active(project(input)), ['knowledge:lease'])
  assert.equal(project(input).expires, Date.parse(start))
  assert.deepEqual(active(project(input, '2026-01-02T00:00:00.000000001Z')), [])
})

test('user card evolution stays in its own namespace when the library reuses identical ids', () => {
  const cards = ['workspace', 'user'].flatMap(scope => [
    { id: 'knowledge:a', scope, subject: 'First', extensions: scope === 'user' ? { supersededBy: 'knowledge:b' } : {} },
    { id: 'knowledge:b', scope, subject: 'Second' },
  ])
  const view = project({ cards })
  assert.deepEqual(active(view), ['knowledge:a', 'knowledge:b', 'user/knowledge:b'])
  assert.equal(view.byRef.get('user/knowledge:a').successor, 'user/knowledge:b')
  assert.ok(!view.incoming.has('knowledge:b'))
})

test('legacy archive bindings distinguish unresolved scope from global and multiple projects', () => {
  const cards = ['unknown', 'global', 'both'].map(name => ({
    id: 'knowledge:' + name, subject: name, scope: 'project', projectId: null,
  }))
  bindArchivedKnowledgeScope(cards[1], { workspaceGlobal: true, projectIds: [] })
  bindArchivedKnowledgeScope(cards[2], { workspaceGlobal: false, projectIds: ['project:b', 'project:a'] })
  const view = project({ cards })
  assert.deepEqual(active(view), ['knowledge:both', 'knowledge:global'])
  assert.deepEqual(view.byRef.get('knowledge:global').projectIds, [])
  assert.deepEqual(view.byRef.get('knowledge:both').projectIds, ['project:a', 'project:b'])
})

test('raw work state is not decision validity and foreign target projects are excluded', () => {
  const work = [{ id: 'work:done', projectId: 'project:a', title: 'Release', kind: 'Story',
    revision: 3, status: 'done', involvedProjects: { targets: [
      { libraryId: context.workspaceId, projectId: 'project:b' },
      { libraryId: 'workspace:other', projectId: 'project:c' },
    ] }, relations: { forward: { decidedIn: ['minutes:old#D1'] } } }]
  const view = project({ work })
  assert.deepEqual(active(view), ['work:done'])
  const row = view.byRef.get('work:done')
  assert.equal(row.state, 'done')
  assert.deepEqual(row.projectIds, ['project:a', 'project:b'])
  assert.deepEqual(view.incoming.get('minutes:old#D1'), ['work:done'])
})

test('minimal legacy minutes retain the original text without inventing source time', () => {
  const view = project({ minutes: [{ id: 'minutes:legacy', decisions: ['Original'] }] })
  const row = view.byRef.get('minutes:legacy#D1')
  assert.equal(row.text, 'Original')
  assert.equal(row.time.recordedAt, null)
})

test('a removed card preserves its dated replacement for tracing', () => {
  const cards = [{ id: 'knowledge:removed', subject: 'Previous', status: 'removed',
    removal: { reason: 'superseded', removedAt: start, supersededBy: 'knowledge:new' } },
  { id: 'knowledge:new', subject: 'New' }]
  const view = project({ cards })
  assert.deepEqual(active(view), ['knowledge:new'])
  const prior = view.byRef.get('knowledge:removed')
  assert.equal(prior.successor, 'knowledge:new')
  assert.equal(prior.time.validUntil, start)
})

test('expanded minutes use the date of the declaring record even when declarations are omitted', () => {
  const minutes = [{ id: 'minutes:one', recordedAt: before, decisions: [
    { number: 1, text: 'Prior', status: 'obsolete', declaredIn: 'minutes:two',
      supersededBy: { decision: 'minutes:two#D1', text: 'Next', status: 'valid' } },
    { number: 2, text: 'Withdrawn', status: 'obsolete', declaredIn: 'minutes:two', supersededBy: null },
  ] }, { id: 'minutes:two', recordedAt: end, decisions: [
    { number: 1, text: 'Next', status: 'valid', supersedes: ['minutes:one#D1'] },
  ] }]
  assert.deepEqual(active(project({ minutes })), ['minutes:one#D1', 'minutes:one#D2'])
  assert.deepEqual(active(project({ minutes }, end)), ['minutes:two#D1'])
})
