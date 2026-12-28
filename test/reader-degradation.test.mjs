// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, statfsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

// Run the actual bridge in a private process. The peer injects only framed
// failures. A successful native handoff must never look like a delivered hit.
async function exercise() {
  const { strict: check } = await import('node:assert')
  const { createServer } = await import('node:net')
  const { once } = await import('node:events')
  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const home = process.env.HOME
  const load = path => import(pathToFileURL(join(home, path)))
  const { attempt, directory, socketPath } = await load('hosts/bridge.mjs')
  const packages = '.baselines/einzbern/dist/build/packages/'
  const { initializeLibrary, createProject, recordMinutes } = await load(packages + 'core/src/workspace.js')
  const { readRecallQuery } = await load(packages + 'cli/src/recall-fast.js')
  const libraryPath = join(home, 'library')
  const at = new Date().toISOString()
  await initializeLibrary({ root:libraryPath, createdAt:at })
  const created = await createProject(libraryPath, { externalKey:'TEST-ORCHESTRA', name:'Orchestra', occurredAt:at })
  const cwd = process.cwd(), project = created.projects[0].id, libraryId = created.metadata.workspaceId
  const query = '借阅乐器归还日期'
  const written = await recordMinutes(libraryPath, { projectId:project, externalKey:'TEST-MIN-967',
    title:query, summary:query, decisions:[query + '为周五'], linkedWorkIds:[], decidedBy:['agent:fixture'], occurredAt:at })
  const binding = { via:'project-path', libraryPath, libraryId, entry:{ projectId:project, projectPath:cwd } }
  const request = { cwd, project, at, query, host:'cli', limit:3 }
  mkdirSync(directory, { recursive:true, mode:0o700 })
  writeFileSync(join(directory, 'session-key'), Buffer.alloc(32), { mode:0o600 })
  let fault, frames = 0
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    let frame = ''
    socket.on('data', part => {
      frame += part
      if (!frame.endsWith('\n')) return
      const { version, id, slot } = JSON.parse(frame.slice(64))
      frame = ''
      check.equal(slot, 'R')
      frames++
      if (fault === 'service_deadline') return
      socket.end(JSON.stringify({ version, id, error:fault, indexStage:'index_read' }) + '\n')
    })
  })
  async function verify(reason, count = 1) {
    const receipts = []
    const answer = await attempt(request, async () => binding, { source:r => receipts.push(r) })
    // A spent service deadline hands off to the CLI reader below.
    // Other faults still have time to serve the verified whole-library view.
    if (reason === 'service_deadline') check.equal(answer, undefined)
    else {
      check.equal(answer.headEventHash, written.headEventHash)
      check.equal(answer.workspaceId, libraryId)
      check.equal(answer.references[0].ref, written.minutes[0].id + '#D1')
      check(answer.context[0].includes(query + '为周五'))
    }
    check.equal(receipts.length, 1)
    const [receipt] = receipts
    check.equal(receipt.route, 'native')
    check.equal(receipt.native, true)
    check.equal(receipt.reason, reason)
    check.equal(receipt.attempts, count)
    check.deepEqual(receipt.retries, Array(count - 1).fill(reason))
    if (reason === 'index_corrupt')
      check.deepEqual(receipt.indexEvidence, [{ attempt:1, polls:0,
        failed:[{ key:'R', reason, stage:'index_read' }] }])
    check(!JSON.stringify(receipt).includes(request.query))
    const { authorityState, result } = await readRecallQuery(libraryPath, query, { at, projectId:project, limit:3 })
    check.equal(authorityState.headEventHash, written.headEventHash)
    check.equal(result.records[0]?.id, written.minutes[0].id)
  }
  check.match(written.headEventHash, /^[0-9a-f]{64}$/u)
  await verify('ENOENT')
  const receipts = []
  const pinned = await attempt({ ...request, query:'TEST-MIN-967#D1' }, async () => binding,
    { source:r => receipts.push(r) })
  check.equal(receipts.length, 1)
  check.equal(receipts[0].route, 'rules-pinned')
  check.equal(receipts[0].reason, 'ENOENT')
  check.equal(pinned.headEventHash, written.headEventHash)
  check.equal(pinned.context.length, 1)
  check(pinned.context[0].includes(written.minutes[0].id + '#D1'))
  server.listen(socketPath)
  await once(server, 'listening')
  try {
    chmodSync(socketPath, 0o600)
    fault = 'index_corrupt'
    await verify(fault)
    await verify(fault)
    fault = 'index_building'
    await verify(fault, 4)
    fault = 'service_deadline'
    await Promise.all([verify(fault), verify(fault)])
    fault = 'inference_timeout'
    await verify(fault)
    check.equal(frames, 9)
  } finally { server.close() }
  await verify('ENOENT')
}

test('isolated R bridge hands off once on unavailable service, corrupt index and deadlines', t => {
  if (!['linux','darwin'].includes(process.platform)) return t.skip('unsupported platform')
  const tmp = mkdtempDisposableSync('/tmp/emx-lab-')
  t.after(() => tmp.remove())
  const home = realpathSync(tmp.path)
  if (process.platform === 'darwin' && statfsSync(home).type !== 0x1a) return t.skip('requires APFS')
  const device = join(home, '.einzbern'), cwd = join(home, 'project')
  for (const path of [device, cwd, join(home, 'hosts')]) mkdirSync(path, { mode:0o700 })
  // Recreate the release layout without installing or editing the checkout.
  const repo = new URL('../', import.meta.url)
  copyFileSync(new URL('package.json', repo), join(home, 'release.json'))
  copyFileSync(new URL('hosts/bridge.mjs', repo), join(home, 'hosts/bridge.mjs'))
  for (const path of ['.baselines','engine','runtime','policies','traces','hosts/advisory.mjs','hosts/recovery.mjs'])
    symlinkSync(realpathSync(new URL(path, repo)), join(home, path))
  const child = spawnSync(process.execPath, ['--input-type=module','--eval','await (' + exercise + ')()'], {
    cwd, env:{ PATH:process.env.PATH, HOME:home, TMPDIR:home, EMX_LAB_HOME:home,
      EINZBERN_HOME:device, EMX_DIAGNOSTIC:'1' }, encoding:'utf8', timeout:30000,
  })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
})
