// SPDX-License-Identifier: Apache-2.0
// Install a disposable engine and compare seven hook outputs to independent CLI reads.
// node eval/hook-output.mjs <archive> <sha256> <models> <matching installer>
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

process.umask(0o077)
const [archive, hash, models, installer] = process.argv.slice(2)
assert(archive && models && installer && /^[0-9a-f]{64}$/u.test(hash))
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
let service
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

const hosts = ['codex', 'claude-code', 'kiro', 'antigravity', 'opencode', 'devin', 'dsh']
const hook = join(device, 'engine/hook.mjs')
function command(argv, extra={}, data) {
  const out = spawnSync(process.execPath, argv, { ...settings, env:{ ...env, ...extra }, input:data })
  assert.equal(out.status, 0, out.stderr)
  const receipts = out.stderr.split('\n').filter(s => s.startsWith('{"route"')).map(s => JSON.parse(s))
  return { text:out.stdout, receipts, diagnostic:receipts[0] }
}
function body(host, reply) {
  if (host === 'kiro') return reply.endsWith('\n') ? reply.slice(0,-1) : reply
  if (!reply) return ''
  const value = JSON.parse(reply)
  if (host === 'antigravity') return value.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
  assert.equal(value.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  return value.hookSpecificOutput.additionalContext
}
function invokeHost(host, prompt, extra, invocationNum=0) {
  const body = { cwd, prompt, ...(host === 'antigravity' && { lastUserInput:prompt, invocationNum }) }
  return command([hook, 'user-prompt-submit'],
    { ...extra, EINZBERN_HOST:host, ...(host === 'kiro' && { USER_PROMPT:prompt }) }, JSON.stringify(body))
}
function receipt(run, point, lines) {
  assert.equal(run.receipts.length, 1, point)
  const d = run.diagnostic
  assert.equal(d.deliveryPoint, point)
  assert.equal(d.deliveredBytes, Buffer.byteLength(lines.join('\n')))
  assert.equal(d.deliveredCount, lines.length)
  assert.equal(d.empty, !lines.length)
  return d
}

try {
  mkdirSync(cwd)
  const install = await call(['--version', version, '--archive', resolve(archive), '--sha256', hash,
    '--model-archive', resolve(models)], resolve(installer))
  assert(install.ok && install.archiveSha256 === hash && install.current.version === version)
  await call(['init', '--workspace', library, '--project', cwd, '--at', at(), '--project-name', 'Delivery checks',
    '--cloud-hosted', 'false'])
  const project = (await call(['rule-list', '--project', cwd])).projectId
  const flags = ['--workspace', library, '--project-id', project]

  const query = 'Compare the parcel transfer schedule 快件交接'
  const created = await call(['minutes-record', ...flags, '--at', at(), '--actor', 'agent:lab',
    '--external-key', 'SYN-DELIVERY', '--title', 'Delivery receipt', '--summary', query,
    '--decisions', 'Review the parcel transfer schedule 快件交接'])
  assert(created.localCommitted && created.verifiedReadback)
  const head = await checkedHead()
  await start()
  const warm = await call(['emx-warm', '--wait'])
  assert(warm.indexReady && warm.head === head)
  const file = join(app, 'events.sqlite')
  assert(!existsSync(file))
  const prompts = [query, 'Is the previous decision still valid?']
  const defaults = new Map()
  for (const host of hosts) {
    const first = invokeHost(host, query, { EMX_DIAGNOSTIC:'0' })
    assert.equal(first.receipts.length, 0)
    const context = body(host, first.text)
    assert(context.length > 0, host)
    defaults.set(host, context)
  }
  assert(!existsSync(file))
  assert((await call(['emx-telemetry', 'on'])).enabled)
  for (const native of [false,true]) for (const [i, prompt] of prompts.entries()) {
    const extra = native ? { EMX_NATIVE_RECALL:'1' } : {}
    // The native hook can send full decision lines. A candidates-only
    // read is shorter. Compare the actual view for hits and the separate
    // reminder field for verified empty answers.
    const read = command([cli, 'recall', ...flags, ...(native && !i ? [] : ['--view', 'candidates']),
      '--at', at(), '--query', prompt], extra)
    const answer = JSON.parse(read.text)
    assert.equal(answer.headEventHash, head)
    const lines = answer.context
    assert.equal(!lines.length, Boolean(i))
    const expected = lines.join('\n')
    const route = receipt(read, 'cli_write', lines).route
    assert.equal(route, native ? 'native' : 'model')
    const row = { route, count:lines.length, bytes:Buffer.byteLength(expected), hosts:[] }
    for (const host of hosts) {
      const out = invokeHost(host, prompt, extra)
      const d = receipt(out, 'hook_result', lines)
      assert.equal(d.route, route, host)
      const text = body(host, out.text)
      if (i) {
        assert.equal(d.reminder, 'DECISION_UNVERIFIED')
        assert(text.includes(answer.decisionReminder.message), host)
      } else {
        assert(text === expected || text.startsWith(expected + '\n'), host)
        if (!native) assert.equal(text, defaults.get(host))
      }
      row.hosts.push(host)
    }
    results.push(row)
    assert.equal(await checkedHead(), head)
  }
  const repeated = invokeHost('antigravity', query, {}, 1)
  assert(!repeated.receipts.length && !body('antigravity', repeated.text))
  assert(!(await call(['emx-telemetry', 'off'])).enabled)
  const last = invokeHost('codex', query, { EMX_DIAGNOSTIC:'0' })
  assert.equal(last.receipts.length, 0)
  assert.equal(body('codex', last.text), defaults.get('codex'))
  await stop()
  const { Journal } = await import(join(device,'engine',version,'emx/traces/store.mjs'))
  const journal = new Journal(app)
  try {
    const { delivered, deliveryDetail } = journal.review()
    const n = results.length, width = hosts.length + 1
    const sum = k => results.reduce((v,r) => v+r[k],0) * width
    assert.deepEqual(delivered, { requests:n*width, empty:n*width/2, entries:sum('count'), bytes:sum('bytes') })
    assert.deepEqual(deliveryDetail, { cliWrite:n, hookResult:hosts.length*n, unknown:0, withheld:0 })
    const records = journal.db.prepare("SELECT payload FROM events WHERE kind='delivery'").all()
    for (const item of records) for (const value of [...prompts, cwd, head, project, created.ids[0]])
      assert(!item.payload.includes(value))
    console.log(JSON.stringify({ version, hash, delivered, deliveryDetail, results }))
  } finally { journal.close() }
} finally {
  await stop()
  scratch.remove()
}
