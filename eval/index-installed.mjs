// SPDX-License-Identifier: Apache-2.0
// Exercise an installed archive against an isolated cache, real model and synthetic Ether.
// node eval/index-installed.mjs <archive> <sha256> <models> <matching installer> [--idle|--direct|--read|--cycles=N]
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

process.umask(0o077)
const [archive, hash, models, installer, mode] = process.argv.slice(2)
const idle = mode === '--idle'
const direct = mode === '--direct'
const read = mode === '--read'
const cycles = Number(/^--cycles=([1-9]\d{0,2})$/u.exec(mode)?.[1] ?? 0)
assert(archive && models && installer && /^[0-9a-f]{64}$/u.test(hash) && (!mode || idle || direct || read || cycles))
const version = basename(archive).replace('.community.tar.gz', '')
const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
const root = realpathSync(scratch.path)
const cwd = join(root, 'project'), app = join(root, '.local/share/emx'), device = join(root, '.einzbern')
const library = join(root, 'Ether'), cli = join(device, 'engine/einzbern.mjs')
const uv = name => execFileSync('uv', [name, 'dir'], { encoding: 'utf8' }).trim()
const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, EMX_LAB_HOME: root, EINZBERN_HOME: device,
  EMX_DIAGNOSTIC: '1', UV_OFFLINE: '1', HF_HUB_OFFLINE: '1', UV_CACHE_DIR: uv('cache'), UV_PYTHON_INSTALL_DIR: uv('python') }
const settings = { cwd, env, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 ** 2 }
const invoke = promisify(execFile)
const call = async (args, command = cli) => JSON.parse((await invoke(process.execPath, [command, ...args], settings)).stdout)
const at = () => new Date().toISOString()
const status = async () => (await call(['emx-status'])).response
const checkedHead = async () => (await call(['rule-list', '--project', cwd])).headEventHash
const results = []
let service, db
async function start() {
  service = spawn(process.execPath, [join(device, 'engine', version, 'emx/hosts/memory.mjs')],
    { cwd: app, env, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 300; i++) {
    await delay(100)
    assert.equal(service.exitCode, null)
    if (existsSync(join(app, 'memory.sock')) && (await status()).ready) break
  }
  assert((await status()).ready && !(await status()).telemetry)
}
async function stop() {
  if (service && service.exitCode === null && !service.signalCode) {
    const end = once(service, 'exit')
    service.kill()
    await end
  }
  service = undefined
}
async function advisory(kind, head, diagnostic = true) {
  const start = performance.now()
  const opts = diagnostic ? settings : { ...settings, env: { ...env, EMX_DIAGNOSTIC: '0' } }
  const request = invoke(process.execPath, [cli, 'emx-advise', kind], opts)
  request.child.stdin.end('Review batch transfer schedule')
  let value
  try {
    value = JSON.parse((await request).stdout)
  } catch (err) {
    const line = err.stderr?.split('\n').find(v => v.startsWith('{"route"'))
    if (!line || !diagnostic) throw err
    const d = JSON.parse(line)
    assert(d.slot === 'W' && d.route === 'error')
    return { ok: false, diagnostic: d, ms: Math.round(performance.now() - start) }
  }
  assert(value.response.headEventHash === head && Array.isArray(value.response.suggestions))
  if (!diagnostic) {
    assert.deepEqual(Object.keys(value), ['response'])
    return
  }
  const d = value.diagnostic
  assert(d.head === head && d.slot === 'W')
  return { ok: d.route === 'model', diagnostic: d, head, ms: Math.round(performance.now() - start) }
}
async function repeatCold(warm, path) {
  const head = await checkedHead()
  const rows = []
  for (let cycle = 0; cycle < cycles; cycle++) {
    if (cycle) await start()
    const n = [1, 4, 8, 16][cycle % 4]
    const calls = await Promise.all(Array.from({ length:n }, () => warm()))
    const current = await status()
    const state = current.projects[0]
    assert(!current.telemetry && await checkedHead() === head)
    for (const call of calls) if (call.ok) assert.equal(call.head, head)
    const success = calls.filter(r=>r.ok).length
    if (success === n) assert(state?.indexReady && Object.values(state.indexes).every(s=>s==='ready'))
    await stop()
    assert.equal(realpathSync(path),path)
    assert.equal(lstatSync(path).nlink,1)
    const index = new DatabaseSync(path,{readOnly:true})
    try {
      assert.equal(index.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    } finally { index.close() }
    // Only the disposable cache is retired, after all test clients have exited.
    for (const suffix of ['-journal','-shm','-wal']) assert(!existsSync(path+suffix))
    renameSync(path,join(root,'cycle-'+cycle+'.sqlite'))
    const row = { cycle, n, success, indexes:state?.indexes, errors:state?.indexErrors,
      calls:calls.map(({ok,ms,diagnostic:d})=>({ok,ms,reason:d?.reason,stage:d?.stage,
        retries:d?.retries,indexEvidence:d?.indexEvidence})) }
    rows.push(row)
    console.error(JSON.stringify(row))
  }
  assert(!existsSync(join(app,'events.sqlite')))
  console.log(JSON.stringify({ version, hash, cycles, rows }))
  if (rows.some(r=>r.success!==r.n)) process.exitCode=2
}
try {
  mkdirSync(cwd)
  const install = await call(['--version', version, '--archive', resolve(archive), '--sha256', hash,
    '--model-archive', resolve(models)], resolve(installer))
  assert(install.ok && install.archiveSha256 === hash && install.current.version === version)
  await call(['init', '--workspace', library, '--project', cwd, '--at', at(), '--project-name', 'Index checks',
    '--cloud-hosted', 'false'])
  const project = (await call(['rule-list', '--project', cwd])).projectId
  const flags = ['--workspace', library, '--project-id', project]
  const traces = new Set()
  const recall = async (head, diagnostic = true) => {
    const start = performance.now()
    const opts = diagnostic ? settings : { ...settings, env: { ...env, EMX_DIAGNOSTIC: '0' } }
    const { stdout, stderr } = await invoke(process.execPath, [cli, 'recall', ...flags, '--at', at(),
      '--view', 'candidates', '--query', 'Review batch transfer schedule'], opts)
    const answer = JSON.parse(stdout)
    assert.equal(answer.headEventHash, head)
    assert.equal(answer.governanceReview.targetProjectId, project)
    assert(!Object.hasOwn(answer, 'diagnostic'))
    const bytes = Buffer.byteLength(answer.context.join('\n'))
    assert(bytes <= answer.perPromptBytes)
    const receipts = stderr.split('\n').filter(v => v.startsWith('{"route"'))
    assert.equal(receipts.length, diagnostic ? 1 : 0)
    if (!diagnostic) return
    const d = JSON.parse(receipts[0])
    assert(d.slot === 'R' && ['model', 'rules-pinned', 'native'].includes(d.route))
    assert.equal(d.deliveredCount, answer.context.length)
    assert.equal(d.deliveredBytes, bytes)
    if (d.route !== 'native') {
      assert.equal(d.head, head)
      assert.equal(d.packedCount, answer.context.length)
      assert.equal(d.packedBytes, bytes)
    }
    if (d.route === 'model') {
      assert(d.trace && !traces.has(d.trace))
      traces.add(d.trace)
    }
    return { ok: d.route === 'model', diagnostic: d, head, ms: Math.round(performance.now() - start) }
  }
  await call(['knowledge-init', '--workspace', library, '--acknowledge-disposable', 'true'])
  let previous
  const mutate = async (n, keepDecision = false) => {
    const line = 'Batch transfer schedule ' + n
    const created = await call(['knowledge-create', ...flags, '--at', at(), '--scope', 'project',
      '--external-key', 'LAB-CASE-' + n, '--role-scopes', '-', '--category', 'workflow', '--kind', 'fact',
      '--tags', 'record', '--subject', line, '--summary', line, '--snippet', line,
      '--accountable-owner-id', 'owner:test', '--source-references', '-', '--retrieval', 'default',
      '--freshness', 'fresh', '--last-verified', '-', '--stale-days', '-', '--export', 'metadata-only', '--body', line])
    assert(created.id || created.ids?.length)
    if (keepDecision) return checkedHead()
    const m = await call(['minutes-record', ...flags, '--at', at(), '--actor', 'agent:lab',
      '--external-key', 'SYN-INDEX-' + n, '--title', 'Record ' + n, '--summary', line,
      '--decisions', 'Retain the number of batch ' + n,
      ...(previous ? ['--supersedes', previous + '#D1=D1'] : [])])
    assert(m.localCommitted && m.verifiedReadback)
    previous = m.ids[0]
    return checkedHead()
  }
  await mutate(0)
  await start()
  const warm = async () => {
    const start = performance.now()
    try {
      const result = await call(['emx-warm', '--wait'])
      return { ok: result.indexReady, head: result.head, diagnostic: result.diagnostic,
        ms: Math.round(performance.now() - start) }
    } catch (error) {
      const line = error.stderr?.split('\n').find(v => v.startsWith('{"route"'))
      if (!line) throw error
      return { ok: false, diagnostic: JSON.parse(line), ms: Math.round(performance.now() - start) }
    }
  }
  const path = join(app, 'index.sqlite')
  if (cycles) await repeatCold(warm,path)
  else {
    const first = await warm()
    assert(first.ok && first.head === await checkedHead())
    assert(realpathSync(path) === path && lstatSync(path).isFile() && lstatSync(path).nlink === 1)
    db = new DatabaseSync(path)
    const samples = ['unlocked', 'short', 'long', 'sustained', 'corrupt']
    const cases = direct ? ['card', 'minutes'].flatMap(kind => samples.map(name => ({ kind, name }))) :
      samples.map(name => ({ name, kind: read ? 'R' : undefined }))
    const run = (kind, head) => read ? recall(head) : direct ? advisory(kind, head) : warm()
    for (const [i, { name, kind }] of cases.entries()) {
      // Advance the authority head, but keep the currently indexed decision
      // visible. Superseding it here would only damage an ineligible vector.
      const damageMinutes = kind === 'minutes' && name === 'corrupt'
      const head = await mutate(i + 1, damageMinutes)
      const hold = { short: 1500, long: 4000, sustained: Infinity }[name]
      if (name === 'corrupt')
        assert(db.prepare('UPDATE embeddings SET digest=zeroblob(32)').run().changes > 0)
      if (hold) db.exec('BEGIN IMMEDIATE')
      let result
      try {
        const pending = run(kind, head)
        if (Number.isFinite(hold)) {
          await delay(hold)
          db.exec('ROLLBACK')
        }
        result = await pending
      } finally { if (db.isTransaction) db.exec('ROLLBACK') }
      const state = (await status()).projects[0]
      const { attempts, retries, retryDetails, reason, indexEvidence, stage } = result.diagnostic
      const row = { name, kind, ok: result.ok, ms: result.ms, attempts, retries, retryDetails, reason, stage, indexEvidence,
        ...(read && { route: result.diagnostic.route, delivered: result.diagnostic.deliveredCount,
          bytes: result.diagnostic.deliveredBytes, projection: result.diagnostic.projectionSource }),
        errors: state?.indexErrors }
      if ((direct || read) && name === 'corrupt') assert(!result.ok && attempts === 1)
      if (result.ok) assert.equal(result.head, head)
      assert.equal(await checkedHead(), head)
      if (!result.ok) {
        if (name === 'corrupt') db.exec('DELETE FROM embeddings')
        const recovery = await run(kind, head)
        assert(recovery.ok && recovery.head === head)
        row.freshRecoveryMs = recovery.ms
      }
      if (direct) await advisory(kind, head, false)
      if (read) await recall(head, false)
      assert.equal(await checkedHead(), head)
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      results.push(row)
      console.error(JSON.stringify(row))
    }
    let afterIdle
    if (idle) {
      const head = await checkedHead()
      await delay(52000)
      const s = await status()
      const start = performance.now()
      const answer = await invoke(process.execPath, [cli, 'emx-warm', '--wait'], settings)
      assert.equal(JSON.parse(answer.stdout).head, head)
      const elapsedMs = Math.round(performance.now() - start)
      const writer = await status()
      const adv = Promise.all(['minutes', 'card'].map(async kind => {
        const started = performance.now()
        const p = invoke(process.execPath, [cli, 'emx-advise', kind], settings)
        p.child.stdin.end('Review batch transfer schedule')
        const r = JSON.parse((await p).stdout)
        assert(r.response.headEventHash === head && r.diagnostic.head === head && r.diagnostic.route === 'model')
        return { kind, ms: Math.round(performance.now() - started), poolHit: r.diagnostic.workerTiming?.poolHit }
      }))
      afterIdle = { residentBefore: s.writer, residentAfter: writer.writer, writers: writer.writerProcesses,
        idleSeconds: 52, elapsedMs, advisory: await adv }
      assert.equal(head, await checkedHead())
    }
    assert(!(await status()).telemetry && !existsSync(join(app, 'events.sqlite')))
    console.log(JSON.stringify({ version, hash, installed: install.installTreeDigest, firstMs: first.ms,
      ...(direct || read ? { direct, read, checkedCurrentHeads: cases.length } : {}), results, afterIdle }, null, 2))
  }
} finally {
  db?.close()
  await stop()
  scratch.remove()
}
