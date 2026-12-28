// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, realpathSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildGeneration, publication } from '../engine/generation.mjs'
import { createReaderCache } from '../engine/reader-cache.mjs'
import { continuation, projectionGate } from '../hosts/projections.mjs'

test('a verified 56s publisher can satisfy a later lease, but no late frame can replace a new head', async t => {
  if (!['darwin', 'linux'].includes(process.platform)) return t.skip('local volume required')
  const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
  const home = realpathSync(scratch.path)
  const original = process.env
  const previousHome = original.HOME
  t.after(() => {
    process.env = original
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    scratch.remove()
  })
  if (process.platform === 'darwin' && statfsSync(home).type !== 0x1a) return t.skip('APFS required')
  const root = join(home, 'synthetic.ether'), device = join(home, '.einzbern')
  // Keep the native HOME used by os.homedir() in sync with the isolated JS environment.
  process.env.HOME = home
  process.env = { PATH: original.PATH, HOME: home, EMX_LAB_HOME: home, EINZBERN_HOME: device }
  mkdirSync(device, { mode: 0o700 })
  const { initializeLibrary, createProject, recordMinutes } =
    await import('../.baselines/einzbern/dist/build/packages/core/src/workspace.js')
  const { initializeKnowledgeStore } =
    await import('../.baselines/einzbern/dist/build/packages/core/src/knowledge-core.js')
  const at = '2025-10-01T00:00:00Z'
  const { metadata: { workspaceId } } = await initializeLibrary({ root, createdAt: at })
  const created = await createProject(root, { externalKey: 'LATE', name: 'Late', occurredAt: at })
  const project = created.projects[0].id
  await initializeKnowledgeStore(root, { disposableAcknowledged: true })
  const binding = { libraryId: workspaceId, libraryPath: root, entry: { projectId: project, projectPath: root } }
  const projectNow = async () => publication(await buildGeneration(binding, device, new Date().toISOString()))
  const gate = projectionGate()
  const published = []
  const cache = createReaderCache({ device, published(key, gen) {
    published.push(gen.header.headEventHash)
    gate.published(key, gen.epoch)
  } })
  const first = await projectNow()
  const { epoch } = first
  function start() {
    const socket = new EventEmitter()
    socket.destroy = () => assert.fail('closed a slow builder before its deadline')
    const id = randomUUID(), version = 'synthetic'
    assert.equal(gate.wait(workspaceId, epoch, id, socket), undefined)
    const request = { id, version, workspaceId, project, epoch, slot: 'W', inline: true }
    const frame = continuation(request, { id, version, projection: first })
    return { socket, frame }
  }

  // Keep the original long-build case. Three exclusive leases expire, but
  // the still-connected first producer can deliver an independently verified view.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slow = start()
  const followers = Array.from({ length: 63 }, () => gate.wait(workspaceId, epoch, randomUUID()))
  t.mock.timers.tick(15000)
  assert((await Promise.all(followers)).every(result => result === 'projection_lost'))
  const delayed = []
  for (let attempt = 0; attempt < 2; attempt++) {
    delayed.push(start())
    const joined = gate.wait(workspaceId, epoch, randomUUID())
    t.mock.timers.tick(15000)
    assert.equal(await joined, 'projection_lost')
  }
  const live = start()
  const joined = gate.wait(workspaceId, epoch, randomUUID())
  t.mock.timers.tick(11000)
  const gen = await cache.resolve(slow.frame, root)
  assert.equal(await joined, 'published')
  assert.equal(await cache.resolve(live.frame, root), gen)
  assert.deepEqual(published, [first.header.headEventHash])
  slow.socket.emit('close')
  live.socket.emit('close')
  t.mock.timers.tick(9000)

  // Only the fixture writes. Replaying late *projections* cannot repeat it.
  const write = await recordMinutes(root, { projectId: project, occurredAt: at, externalKey: 'LATE-ONE',
    title: 'Transport', summary: 'Synthetic', decisions: ['Use the west dock.'], decidedBy: [], linkedWorkIds: [] })
  const current = await projectNow()
  const request = { workspaceId, project, epoch: current.epoch, projection: current }
  const active = await cache.resolve(request, root)
  assert(!gen.valid())
  for (const { socket, frame } of delayed) {
    await assert.rejects(cache.resolve(frame, root), /snapshot_changed/)
    socket.emit('close')
  }
  t.mock.timers.tick(30000)
  assert.equal(await cache.resolve(request, root), active)
  assert.deepEqual(published, [first.header.headEventHash, write.headEventHash])
  const ref = write.minutes[0].id + '#D1'
  const body = await active.readBatch([ref], { headEventHash: write.headEventHash })
  assert.equal(body.records[0].record.decisions[0].text, 'Use the west dock.')
  assert.equal((await projectNow()).header.headEventHash, write.headEventHash)
})
