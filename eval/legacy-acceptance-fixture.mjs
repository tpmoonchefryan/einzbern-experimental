// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeLibrary, createProject, createWork, admitTemplateInWorkspace, defaultWorkContentTemplate,
  workContentDraft, workContent, annotateWork, recordMinutes, validateWorkspace, appendEvents,
} from '../.baselines/einzbern/dist/build/packages/core/src/index.js'
import { transitionWorkDelta } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'

export async function legacyFixture(t, { expand = true } = {}) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'legacy-'))
  const workspace = join(realpathSync(temp.path), 'library')
  const prior = process.env.EINZBERN_HOME
  process.env.EINZBERN_HOME = join(temp.path, 'device')
  t.after(() => {
    if (prior === undefined) delete process.env.EINZBERN_HOME
    else process.env.EINZBERN_HOME = prior
    temp.remove()
  })
  let tick = 0
  const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString().replace('.000Z', 'Z')
  const key = () => 'TEST-' + randomBytes(8).toString('hex').toUpperCase()
  const candidate = randomBytes(20).toString('hex')
  await initializeLibrary({ root: workspace, createdAt: at() })
  let state = await createProject(workspace, { name: 'Fixture', externalKey: key(), occurredAt: at() })
  const projectId = state.projects[0].id
  const ownerId = 'owner:fixture'
  const receipts = {}
  for (const kind of ['Initiative', 'Epic', 'Story']) {
    const template = defaultWorkContentTemplate(kind)
    state = await admitTemplateInWorkspace(workspace, { template, ownerId, occurredAt: at() })
    receipts[kind] = state.templates.find(row => row.template.id === template.id).receipt
  }
  const row = id => state.work.find(record => record.id === id)
  async function add(kind, parentId) {
    const externalKey = key()
    state = await createWork(workspace, { projectId, externalKey, kind, parentId, title: 'Synthetic retention',
      content: workContentDraft(kind), templateAdmission: receipts[kind], occurredAt: at() })
    return state.work.find(record => record.externalKey === externalKey).id
  }
  const init = await add('Initiative', null), epics = [], stories = []
  for (let i = 0; i < 3; i++) epics.push(await add('Epic', init))
  for (const index of [0, 0, 1, 1, 2, 1]) stories.push(await add('Story', epics[index]))
  const ids = [init, ...epics, ...stories]
  const amend = async (id, content) => {
    state = await annotateWork(workspace, { id, content, occurredAt: at() })
  }
  for (const id of ids) {
    const { kind, parentId } = row(id)
    const draft = workContentDraft(kind)
    const details = Object.fromEntries(Object.keys(draft.details).map(k => [k, 'Retain fixture output']))
    if (id === init) details.acceptanceScope = 'initiative'
    const lineage = [id]
    if (parentId) lineage.push(parentId)
    if (kind === 'Story') lineage.push(init)
    const ref = workId => ({ workId, requirementId: 'R', version: 1 })
    const count = kind === 'Story' ? [3, 3, 4, 4, 4, 4][stories.indexOf(id)] : id === epics[2] ? 8 : lineage.length
    const acceptance = Array.from({ length: count }, (_, i) => ({ id: 'A' + i, version: 1,
      requirement: ref(lineage[i % lineage.length]), scenario: 'Retention case ' + i,
      expected: 'Retained output', method: 'Compare fixture bytes' }))
    await amend(id, { ...draft, goal: 'Retain output', scope: 'One output', details,
      sources: [{ id: 's', kind: 'user-request', locator: 'fixture:request', version: '1', extraction: 'complete', text: 'Retain output' }],
      requirements: [{ id: 'R', version: 1, text: 'Retain output', sourceIds: ['s'], shared: false, disposition: 'required' }],
      allocations: ids.filter(child => row(child).parentId === id).map(childId => ({ ...ref(id), childId, responsibility: 'implementation' })),
      acceptance, completion: { result: 'Retained output', codeVersion: candidate },
      evidence: kind === 'Story' ? observations(id, acceptance) : [] })
  }
  function observations(id, acceptance) {
    return acceptance.map(a => ({ acceptanceId: a.id, acceptanceVersion: 1, requirement: a.requirement,
      locator: 'fixture:' + id + '/' + a.id, codeVersion: candidate, actual: 'Retained bytes match fixture', outcome: 'satisfied', kind: 'machine' }))
  }
  const move = async (list, status) => {
    const occurredAt = at()
    state = await appendEvents(workspace, list.map(id => transitionWorkDelta({ id, status, occurredAt,
      summary: 'Independent comparison for ' + candidate })), { occurredAt })
  }
  for (const status of ['ready', 'active']) await move(ids, status)
  await move([...stories, ...epics, init], 'pending-validate')
  await move(stories, 'validated')
  async function decision(text, linkedWorkIds) {
    const externalKey = key()
    state = await recordMinutes(workspace, { projectId, externalKey, title: text, summary: text,
      linkedWorkIds, decidedBy: [ownerId], decisions: [text], occurredAt: at() })
    return state.minutes.find(m => m.externalKey === externalKey).id + '#D1'
  }
  const signoff = await decision('Accept retained output for ' + candidate, stories)
  const changeDecision = await decision('Extend retention to two outputs', [init])
  const before = await validateWorkspace(workspace)
  if (!expand) return { workspace, projectId, init, epics, stories, candidate, before, state: before, signoff, at }
  const old = workContent(row(init))
  await amend(init, { ...old, scope: 'Two outputs', details: { ...old.details, boundary: 'Also retain metadata' }, changeDecision })
  const epic = epics[2], content = workContent(row(epic))
  await amend(epic, { ...content, evidence: observations(epic, content.acceptance) })
  await move([epic], 'validated')
  state = await validateWorkspace(workspace)
  return { workspace, projectId, init, epics, stories, candidate, before, state, signoff, at }
}
