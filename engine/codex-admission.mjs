import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Identify the desktop client that launched this shell. Never select an
// unrelated CLI from PATH or promote a saved observation to a current one.
function desktop() {
  let parent = process.ppid
  for (let hop = 0; hop < 10 && parent > 1; hop++) {
    const row = execFileSync('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(parent)], { encoding: 'utf8' }).trim()
    const match = /^(\d+)\s+(.+)$/u.exec(row)
    if (!match) break
    const [, pid, file] = match
    if (/^\/(?:Applications|Users\/[^/]+\/Applications)\/(?:ChatGPT|Codex)\.app\/Contents\/(?:Resources\/codex-cli\/CodexCLI\.app\/Contents\/MacOS|Resources)\/codex$/u.test(file)) {
      assert.equal(realpathSync(file), file)
      return file
    }
    parent = Number(pid)
  }
  throw Error('owning_codex_desktop_not_found')
}

async function hooks(binary, cwd, version) {
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const timer = setTimeout(() => child.kill('SIGKILL'), 12000)
  const input = createInterface({ input: child.stdout })
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n')
  child.on('error', () => input.close())
  child.stdin.on('error', () => input.close())
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'emx_guard', version: '1' },
      capabilities: { experimentalApi: true } } })
    let initialized = false
    for await (const line of input) {
      const reply = JSON.parse(line)
      if (reply.id === 1) {
        assert(!reply.error && reply.result?.userAgent?.includes('/' + version))
        initialized = true
        send({ method: 'initialized' })
        send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } })
      } else if (reply.id === 2 && initialized) {
        assert(!reply.error && Array.isArray(reply.result?.data))
        return reply
      }
    }
    throw Error('codex_hooks_unavailable')
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
  }
}

export async function observeCodex(project) {
  const cwd = realpathSync(project)
  const binary = desktop()
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim().split(' ').at(-1)
  const config = join(homedir(), '.codex/config.toml')
  const fingerprint = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  const before = fingerprint(config)
  const raw = await hooks(binary, cwd, version)
  const observedAt = new Date().toISOString()
  const rows = raw.result.data.filter(row => row.cwd === cwd)
  assert.equal(rows.length, 1)
  const row = rows[0]
  const paths = new Set([config])
  const required = ['preToolUse', 'postToolUse', 'userPromptSubmit', 'subagentStart']
  const applicable = name => row.hooks.filter(item => item.eventName === name &&
    item.handlerType === 'command' && item.command?.includes('/*einzbern-hook*/'))
  const current = name => {
    const hits = applicable(name)
    return hits.length === 1 && hits[0].enabled === true && hits[0].trustStatus === 'trusted' &&
      hits[0].matcher == null && /^sha256:[0-9a-f]{64}$/u.test(hits[0].currentHash) && !!hits[0].sourcePath
  }
  for (const name of required) {
    for (const hook of applicable(name)) {
      if (hook.sourcePath) paths.add(realpathSync(hook.sourcePath))
    }
  }
  const files = Array.from(paths, path => ({ path, sha256: fingerprint(path) }))
  assert.equal(before, files[0].sha256, 'configuration_changed')
  // The installed doctor independently checks exact commands, hashes, scope,
  // registration, enabled/trusted states, observation age and durable roles.
  const supported = !row.errors.length && !row.warnings.length && required.every(current)
  return { state: supported ? 'supported' : 'unknown', trust: supported ? 'permitted' : 'unknown',
    preToolUse: current('preToolUse'), native: {
      schemaVersion: 'tcrn.codex-hook-observation.v1', version, observedAt, cwd, raw, files,
    } }
}
