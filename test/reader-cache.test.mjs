// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, realpathSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createReaderCache } from '../engine/reader-cache.mjs'
import { buildGeneration, publication } from '../engine/generation.mjs'
import { nativeRecall } from '../engine/global-recall.mjs'
import { sourceProof } from '../engine/identity.mjs'
import { withFacts } from '../engine/inline-facts.mjs'

function fixture(projectId = 'a', workspaceId = 'library:one', epoch = 'v1') {
  const header = { workspaceId, headEventHash: 'head-' + epoch, version: 1, perPromptBytes: 800,
    governanceReview: { targetProjectId: projectId, references: [], reasonCode: 'NO_TARGETED_DECISIONS' } }
  const pool = [{ kind: 'project', ref: 'project:a', key: 'A', title: 'Cedar', status: 'valid',
    text: 'Cedar', revision: '1' }]
  return { project: projectId, workspaceId, epoch, projection: { epoch, workspaceId, projectId, header, pool } }
}

test('a publication stays atomic on invalidation, incomplete targets, expiry and LRU eviction', async () => {
  const cache = createReaderCache({ capacity: 2 })
  const first = fixture()
  const gen = cache.lookup(first, 'one')
  assert.equal(cache.lookup({ ...first, projection: undefined }, 'one'), gen)
  assert.throws(() => cache.lookup({ ...first, project: 'b', projection: undefined }, 'one'), /need_projection/)
  assert.throws(() => cache.lookup({ ...first, projection: undefined }, 'moved'), /need_projection/)
  const changed = fixture('a', 'library:one', 'v2')
  changed.projection.pool.push(changed.projection.pool[0])
  assert.throws(() => cache.lookup(changed, 'one'), /ambiguous_ref/)
  changed.projection.pool.pop()
  changed.projection.expires = Date.now() - 1
  assert.throws(() => cache.lookup(changed, 'one'), /snapshot_changed/)
  changed.projection.expires = null
  changed.projection.header.governanceReview.reasonCode = 'GOVERNANCE_INCOMPLETE'
  assert.throws(() => cache.lookup(changed, 'one'), /invalid_projection/)
  assert(gen.valid())
  const other = cache.lookup(fixture('a', 'library:two'), 'two')
  cache.lookup(first, 'one')
  cache.lookup(fixture('a', 'library:three'), 'three')
  assert.equal([...cache].length, 2)
  assert(gen.valid())
  assert(!other.valid())
  await assert.rejects(other.readBatch(['project:a']), /snapshot_changed/)
})

test('validity is half-open even for a body already served from a published generation', async () => {
  const cache = createReaderCache()
  const req = fixture()
  const start = '2025-09-01T00:00:00Z'
  const end = '2025-09-02T00:00:00Z'
  req.projection.pool[0].time = { validFrom: start, validUntil: end }
  const gen = cache.lookup(req, 'one')
  assert.equal((await gen.readBatch(['project:a'], { at: start })).records[0].record.name, 'Cedar')
  await assert.rejects(gen.readBatch(['project:a'], { at: end }), /snapshot_changed/)
  await assert.rejects(gen.readBatch(['project:a'], { at: '2025-08-31T23:59:59.999Z' }), /snapshot_changed/)
})

test('incremental hits preserve identity only for unchanged rows, including unchanged-revision edits', () => {
  const cache = createReaderCache()
  const a = fixture()
  const b = fixture('a', 'library:one', 'v2')
  for (const input of [a,b]) {
    input.projection.pool.push({ kind: 'work', ref: 'work:one', key: 'W', title: 'Old',
      status: 'valid', text: 'old', revision: '1' })
  }
  a.projection.pool.push({ ...a.projection.pool[1], ref: 'work:deleted', key: 'GONE' })
  const prior = cache.lookup(a, 'one')
  b.projection.pool[1].title = 'Updated'
  b.projection.pool[1].text = 'updated'
  const gen = cache.lookup(b, 'one')
  assert(!prior.valid())
  assert.equal(prior.hits.get('project:a'), gen.hits.get('project:a'))
  assert.notEqual(prior.hits.get('work:one'), gen.hits.get('work:one'))
  assert.equal(gen.hits.get('work:one').title, 'Updated')
  assert(!gen.byRef.has('work:deleted'))
  assert.deepEqual([...gen.hits], [...createReaderCache().lookup(b, 'one').hits])
  assert.equal(gen.delta.reused, 1)
  assert.equal(gen.delta.updated, 1)
  assert.equal(gen.delta.removed, 1)
})

test('registered and generic readers share a verified library, isolate governance, and see updates on first read', async t => {
  if (!['darwin','linux'].includes(process.platform)) return t.skip('local volume required')
  const dir = mkdtempDisposableSync('/tmp/emx-lab-')
  const home = realpathSync(dir.path)
  const original = process.env
  const previousHome = original.HOME
  t.after(() => {
    process.env = original
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    dir.remove()
  })
  if (process.platform === 'darwin' && statfsSync(home).type !== 0x1a) return t.skip('APFS required')
  const root = join(home, 'test.ether'), device = join(home, '.einzbern')
  // Keep the native HOME used by os.homedir() in sync with the isolated JS environment.
  process.env.HOME = home
  process.env = { PATH:original.PATH, HOME:home, EMX_LAB_HOME:home, EINZBERN_HOME:device }
  mkdirSync(device, { mode:0o700 })
  const { initializeLibrary, createProject, recordMinutes, createWork, updateProject } =
    await import('../.baselines/einzbern/dist/build/packages/core/src/workspace.js')
  const { initializeKnowledgeStore, createKnowledgeUnit, listKnowledgeMetadata, readKnowledgeBodies } =
    await import('../.baselines/einzbern/dist/build/packages/core/src/knowledge-core.js')
  const at = '2025-10-01T00:00:00Z'
  const { metadata: { workspaceId } } = await initializeLibrary({ root, createdAt: at })
  const project = async externalKey => {
    const snapshot = await createProject(root, { externalKey, name: externalKey, occurredAt: at })
    const id = snapshot.projects.find(p => p.externalKey === externalKey).id
    mkdirSync(join(home, id))
    return id
  }
  const a = await project('ALPINE')
  const b = await project('COAST')
  const originalWork = await createWork(root, { kind: 'Initiative', parentId: null, projectId: a,
    externalKey: 'Q-CALIBRATE', title: 'Calibrate gauges', summary: 'Synthetic gauge readback',
    scope: 'Only synthetic measurements.', occurredAt: at })
  const work = originalWork.work[0].id
  const write = async (externalKey, body, change = {}) => {
    const snapshot = await recordMinutes(root, { externalKey, projectId: a, title: 'Fixture rule', summary: 'Gauge',
      decidedBy: ['agent:fixture'], linkedWorkIds: [work], decisions: [body],
      decisionMetadata: [{ title: 'Nominal setting', tags: [], targetProjects: [{ libraryId: workspaceId, projectId: b }] }],
      occurredAt: at, ...change })
    return snapshot.minutes.find(m => m.externalKey === externalKey).id + '#D1'
  }
  const first = await write('Q-ONE', 'Use the east bracket.')
  await initializeKnowledgeStore(root, { disposableAcknowledged: true })
  const body = 'The violet bracket opens at 12 N·m.'
  await createKnowledgeUnit(root, {
    occurredAt: at, externalKey: 'Q-BRACKET', scope: 'project', projectId: a,
    roleScopes: [], category: 'workflow', kind: 'fact', tags: ['fixture'], subject: 'Bracket calibration',
    summary: 'Synthetic bracket', snippet: 'Measure the torque.', accountableOwnerId: 'owner:fixture',
    sourceReferences: [], sourceDigest: null, supersedes: null, linkedWorkIds: [], linkedDecisionIds: [],
    linkedGateIds: [], linkedEvidenceIds: [], retrievalDisposition: 'default', freshnessState: 'fresh',
    lastVerified: null, stalenessPolicy: { maximumAgeDays: null, unknownDisposition: 'fail-closed' },
    exportDisposition: 'metadata-only', body,
  })
  const { records: [card] } = await listKnowledgeMetadata(root, { at })
  const binding = { libraryPath: root, libraryId: workspaceId, entry: { projectId: a, projectPath: join(home, a) } }
  const request = async project => ({ project, workspaceId, epoch: (await sourceProof(binding, device)).key })
  let publications = 0
  const cache = createReaderCache({ device, published() { publications++ }, bodyOptions: { maxRecords: 3 } })
  const requestA = await request(a)
  const [gen, same, other, generic] = await Promise.all([a, a, b, null].map(project =>
    cache.resolve({ ...requestA, project }, root)))
  assert.equal(gen, same)
  assert.equal(publications, 1)
  assert.equal(other.pool, generic.pool)
  assert.equal(gen.pool, generic.pool)
  assert.equal(generic.header.governanceReview.targetProjectId, null)
  assert.deepEqual(gen.header.governanceReview.references, [])
  assert.equal(other.header.governanceReview.references[0].ref, first)
  const query = { host: 'cli', query: card.externalKey }
  const answer = nativeRecall(other, query)
  assert.equal(answer.references[0].ref, card.id)
  assert.equal((await withFacts(other, answer)).references[0].inline.sha256, card.bodySha256)
  const hot = await generic.readBatch([card.id, first, work, card.id, a])
  const independent = await readKnowledgeBodies(root, [card.id], { at })
  assert.deepEqual(hot.records[0].record, independent[0].result)
  assert.equal(hot.records[1].record.decisions[0].text, 'Use the east bracket.')
  assert.equal(hot.records[2].record.id, work)
  assert.deepEqual(hot.records[0], hot.records[3])
  assert.equal(hot.records[4].record.name, 'ALPINE')
  assert.equal(hot.headEventHash, answer.headEventHash)
  assert.equal(generic.readBatch.stats().hits, 1)
  assert(!JSON.stringify(publication(gen)).includes(body))
  await generic.readBatch([work, first], { full: true })
  assert.equal(generic.readBatch.stats().entries, 3)
  assert(generic.readBatch.stats().evictions >= 2)
  await assert.rejects(generic.readBatch([{ ref: card.id, revision: 'wrong' }]), /snapshot_changed/)
  await assert.rejects(generic.readBatch([card.id], { headEventHash: 'wrong' }), /snapshot_changed/)
  await generic.readBatch([card.id])
  const oldProjection = publication(gen)
  const next = await write('Q-TWO', 'Use the west bracket.', { supersedes: [{ decision: first, by: 'D1' }] })
  await assert.rejects(generic.readBatch([card.id]), /snapshot_changed/)
  const updated = await cache.resolve(await request(a), root)
  await assert.rejects(cache.resolve({ ...requestA, projection: oldProjection }, root), /snapshot_changed/)
  assert(updated.valid())
  const current = await buildGeneration(binding, device, new Date().toISOString())
  assert.deepEqual(updated.pool, current.pool)
  assert.deepEqual(nativeRecall(updated, query), nativeRecall(current, query))
  assert.equal(updated.byRef.get(first).status, 'obsolete')
  assert.equal(updated.byRef.get(first).successor, next)
  assert.equal(updated.delta.added, 1)
  assert(updated.delta.reused >= 3)
  assert(!gen.valid() && !other.valid() && !generic.valid())
  await assert.rejects(generic.readBatch([card.id]), /snapshot_changed/)
  await assert.rejects(updated.readBatch([first]), /unsupported_reference/)
  const restarted = await createReaderCache().resolve(await request(a), root)
  assert.deepEqual((await restarted.readBatch([next])).records, (await current.readBatch([next])).records)
  await updateProject(root, { id: a, name: 'ALPINE CAMP', occurredAt: at })
  await assert.rejects(current.readBatch([card.id]), /snapshot_changed/)
  const changed = await cache.resolve(await request(a), root)
  assert.equal((await changed.readBatch([a])).records[0].record.name, 'ALPINE CAMP')
  assert.equal(changed.delta.updated, 1)
})
