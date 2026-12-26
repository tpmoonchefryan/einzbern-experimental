import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
const home = homedir()
const query = process.env.EMX_TEST_QUERY
const first = process.env.EMX_TEST_WORK
assert(first, "Missing EMX_TEST_WORK")
const successor = process.env.EMX_TEST_SUCCESSOR
assert(query && successor, "Set EMX_TEST_QUERY and EMX_TEST_SUCCESSOR to a known test pair")
const launcher = join(home, '.einzbern/engine/einzbern.mjs')
const read = path => JSON.parse(readFileSync(join(home, path), 'utf8'))
const service = () => JSON.parse(execFileSync(process.execPath, [launcher, 'emx-status'])).response
const env = { ...process.env }
for (const key of ['EINZBERN_HOST', 'DEVIN_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'USER_PROMPT']) delete env[key]

async function verify(host, run, name = host) {
  const prior = service()
  const n = prior.hosts?.[host] ?? 0
  const start = performance.now()
  const context = await run()
  const elapsed = performance.now() - start
  const state = service()
  assert(state.enabled && state.ready && state.pid === prior.pid)
  if (state.telemetry) assert.equal(state.hosts[host], n + 1, name + ' did not reach the resident service')
  else assert(!('hosts' in state) && !('last' in state))
  assert.equal(typeof context, 'string')
  assert(context.includes(first) && context.includes(successor), name)
  assert(Buffer.byteLength(context) <= 1600)
  console.log(JSON.stringify({ name, elapsed: Math.round(elapsed), bytes: Buffer.byteLength(context),
    counted: state.telemetry, mandatory: true, service_ms: state.last?.service_ms }))
}

function entry(host, command, invocationNum = 0) {
  const match = command.match(/^node -e "(\/\*einzbern-hook\*\/[^"]+)" user-prompt-submit$/u)
  assert(match && command.includes('engine/hook.mjs'), 'unrecognized launcher')
  const input = { cwd, prompt: query, hook_event_name: 'UserPromptSubmit' }
  const options = { ...env }
  if (host === 'claude-code') options.CLAUDE_PROJECT_DIR = cwd
  if (host === 'devin') options.DEVIN_PROJECT_DIR = cwd
  if (host === 'kiro') options.USER_PROMPT = query
  if (host === 'antigravity') Object.assign(input, { lastUserInput: query, invocationNum, hook_event_name: 'PreInvocation' })
  const out = execFileSync(process.execPath, ['-e', match[1], 'user-prompt-submit'],
    { env: options, cwd, input: JSON.stringify(input), encoding: 'utf8', timeout: 35000 }).trim()
  if (host === 'kiro') return out
  if (host === 'antigravity') return JSON.parse(out).injectSteps?.[0].systemMessage.systemMessage
  return JSON.parse(out).hookSpecificOutput.additionalContext
}

// Exercise DSH first so that the test also works directly after a launchd restart.
const runtime = join(home, '.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node')
// Supply real child processes and captured streams through DSH's subprocess interface.
const subprocess = {
  spawn(options) {
    const child = spawn(runtime, options.argv.slice(1), {
      cwd: options.cwd, env: { ...env, ...options.env }, signal: options.signal,
    })
    const collected = {}
    for (const key of ['stdout', 'stderr']) {
      let text = ''
      child[key].setEncoding('utf8')
      child[key].on('data', chunk => { text += chunk })
      collected[key] = { readFrom: () => ({ text }) }
    }
    const done = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', exitCode => resolve({ exitCode }))
    })
    return { stdin: child.stdin, collected, done }
  },
}
for (const profile of (process.env.EMX_DSH_PROFILES || 'web').split(',')) {
  assert.match(profile, /^[a-z0-9][a-z0-9_-]*$/iu)
  const root = join(home, '.dsh/profiles', profile)
  const yaml = createRequire(join(root, 'package.json'))('js-yaml')
  const entries = yaml.load(readFileSync(join(root, 'cordis.patch.yml'), 'utf8'))
  const config = entries.find(item => item.id === 'mana-orchestrate')?.config ?? {}
  const pluginSource = readFileSync(join(root, 'node_modules/dsh-mana-orchestrate/lib/index.js'), 'utf8')
  // The app supplies the UI peer modules. Run just the installed recall.ts
  // region unchanged under Node, using its actual hook launcher and stdout parser.
  const region = pluginSource.split('//#region src/recall.ts')[1]?.split('//#endregion')[0]
  assert(region?.includes('async function runHook('))
  const builtins = pluginSource.split('\n').filter(line => line.startsWith('import ') && line.includes('from "node:'))
  const module = [...builtins, region, 'export { runHook }'].join('\n')
  const dsh = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'))
  await verify('dsh', async () => {
    const r = await dsh.runHook(subprocess, { event: 'user-prompt-submit',
      payload: { cwd, prompt: query }, deviceHome: config.deviceHome ?? '', timeoutMs: config.timeoutMs ?? 5000 })
    assert.equal(r.reasonCode, 'MANA_RECALL_ANSWERED')
    return r.context
  }, 'dsh/' + profile)
}

for (const [host, file] of [['codex', '.codex/hooks.json'], ['claude-code', '.claude/settings.json'],
  ['devin', '.config/devin/config.json']]) {
  const groups = read(file).hooks.UserPromptSubmit
  const command = groups.flatMap(g => g.hooks).find(h => h.command?.includes('/*einzbern-hook*/')).command
  await verify(host, () => entry(host, command))
}
const kiro = read('.kiro/hooks/einzbern.json').hooks.find(h => h.trigger === 'UserPromptSubmit')
await verify('kiro', () => entry('kiro', kiro.action.command))
const ag = read('.gemini/config/hooks.json').einzbern.PreInvocation[0].command
await verify('antigravity', () => entry('antigravity', ag))
const before = service().hosts?.antigravity
assert.equal(entry('antigravity', ag, 1), undefined)
assert.equal(service().hosts?.antigravity, before)

const plugin = (await import(pathToFileURL(join(home, '.config/opencode/plugins/einzbern/index.js')))).default
await verify('opencode', async () => {
  const callbacks = {}
  const register = async (name, fn) => { callbacks[name] = fn }
  await plugin.setup({ session: { hook: register }, tool: { hook: register }, location: { directory: cwd } })
  const event = { sessionID: 'emx-check', system: [], prompt: { text: query } }
  await callbacks.prompt(event)
  await callbacks.context(event)
  return event.system.map(m => m.text).join('\n')
})
