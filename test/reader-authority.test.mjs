// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readerAuthority } from '../scripts/reader-authority.mjs'

const core = new URL('../.baselines/einzbern/dist/build/packages/core/src/', import.meta.url)
const source = new URL('knowledge-core.js', core)
const text = readFileSync(source, 'utf8')

test('the resident batch overlay accepts only the original knowledge reader', () => {
  assert.throws(() => readerAuthority(text + ' '), /unverified/)
  assert.throws(() => readerAuthority(readerAuthority(text)), /unverified/)
})

test('a reader reuses only its own library view while retaining all per-card checks', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'reader-authority-'))
  const home = realpathSync(temp.path)
  const previous = process.env
  process.env = { ...previous, HOME: home, EINZBERN_HOME: join(home, '.einzbern') }
  t.after(() => {
    process.env = previous
    temp.remove()
  })
  // Load a second instance with the same dependencies and file-relative
  // policy. Exercise the real writer and an unmodified reader as controls.
  const patched = new URL('knowledge-core.js?resident', core)
  const hooks = registerHooks({
    load(url, context, next) {
      if (url !== patched.href) return next(url, context)
      return { format: 'module', shortCircuit: true, source: readerAuthority(text) }
    },
  })
  const reader = await import(patched).finally(() => hooks.deregister())
  const original = await import(source)
  const { initializeLibrary, createProject } = await import(new URL('workspace.js', core))
  const { readRecallAuthority } = await import(new URL('recall-authority.js', core))
  const { withRecallObservation } = await import(new URL('recall-observation.js', core))
  const at = '2026-01-01T00:00:00Z'
  const root = join(home, 'library')
  await initializeLibrary({ root, createdAt: at })
  const state = await createProject(root, { externalKey: 'PROJECT', name: 'Fixture', occurredAt: at })
  await original.initializeKnowledgeStore(root, { disposableAcknowledged: true })
  const body = 'Set the bracket to 12 N·m.'
  await original.createKnowledgeUnit(root, {
    occurredAt: at, externalKey: 'FIXTURE-BRACKET', scope: 'project', projectId: state.projects[0].id,
    roleScopes: [], category: 'workflow', kind: 'fact', tags: ['fixture'], subject: 'Bracket calibration',
    summary: 'Synthetic bracket', snippet: 'Measure the torque.', accountableOwnerId: 'owner:fixture',
    sourceReferences: [], sourceDigest: null, supersedes: null, linkedWorkIds: [], linkedDecisionIds: [],
    linkedGateIds: [], linkedEvidenceIds: [], retrievalDisposition: 'default', freshnessState: 'fresh',
    lastVerified: null, stalenessPolicy: { maximumAgeDays: null, unknownDisposition: 'fail-closed' },
    exportDisposition: 'metadata-only', body,
  })
  const { records: [card] } = await original.listKnowledgeMetadata(root, { at })
  const ids = [card.id, 'knowledge:' + 'f'.repeat(24), card.id]
  const { authority } = await readRecallAuthority(root, true)
  const expected = await original.readKnowledgeBodies(root, ids, { at })
  const fallback = await withRecallObservation(() => reader.readKnowledgeBodies(root, ids, { at }))
  const shared = await withRecallObservation(() => reader.readKnowledgeBodies(root, ids, { at }, authority))
  assert.equal(fallback.observation.materializations, 1)
  assert.equal(shared.observation.materializations, 0)
  assert.deepEqual(shared.value, expected)
  assert.deepEqual(fallback.value, expected)
  assert.equal(shared.value[0].result.body, body)
  assert.equal(shared.value[1].reasonCode, 'KNOWLEDGE_NOT_FOUND')
  assert.equal(shared.value[2].result.body, body)

  for (const [path, token] of [[home, authority], [root, {}], [root, structuredClone(authority)]])
    await assert.rejects(reader.readKnowledgeBodies(path, ids, { at }, token), { reasonCode: 'KNOWLEDGE_PATH_INVALID' })
  await assert.rejects(reader.readKnowledgeBodies(root, ids, { at: 'invalid' }, authority))
  const personal = { scope: 'user', at }
  assert.deepEqual(await reader.readKnowledgeBodies(root, ids, personal, authority),
    await original.readKnowledgeBodies(root, ids, personal))
})
