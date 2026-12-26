import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = join(homedir(), '.einzbern/engine')
const { version } = JSON.parse(readFileSync(join(root, 'current')))
assert.match(version, /^6\.0\.0-experimental\.[1-9]\d*$/u)
const { hosted } = await import(pathToFileURL(join(root, version, 'emx/hosts/bridge.mjs')))
const cwd = process.cwd()
const query = process.env.EMX_TEST_QUERY
const successor = process.env.EMX_TEST_SUCCESSOR
assert(query && successor, "Set EMX_TEST_QUERY and EMX_TEST_SUCCESSOR to a known test pair")
const warmups = 2

function summarize(rows) {
  const result = { n: rows.length }
  for (const key of Object.keys(rows[0])) {
    const values = rows.map(r => r[key]).sort((a, b) => a - b)
    assert(values.every(Number.isFinite))
    result[key] = [0.5, 0.95, 1].map(q => Number(values[Math.ceil(values.length * q) - 1].toFixed(2)))
  }
  return result
}

const resident = []
let head
for (let i = 0; i < warmups + 22; i++) {
  const start = performance.now()
  const { response, diagnostic } = await hosted({ cwd, query, host: 'cli', slot: 'R' })
  const total = performance.now() - start
  head ??= response.headEventHash
  assert.equal(response.headEventHash, head, 'head changed during the benchmark')
  assert(response.context[1].includes(successor))
  if (i >= warmups) resident.push({ total, service: diagnostic.service_ms, rank: diagnostic.inference_ms })
}

const hooks = []
for (let i = 0; i < warmups + 20; i++) {
  const start = performance.now()
  const proc = spawnSync(process.execPath, [join(root, 'hook.mjs'), 'user-prompt-submit'], {
    cwd, encoding: 'utf8', input: JSON.stringify({ cwd, prompt: query }), timeout: 35000,
    env: { ...process.env, EINZBERN_HOST: 'codex', EMX_DIAGNOSTIC: '1' },
  })
  const total = performance.now() - start
  assert.equal(proc.status, 0)
  assert(proc.stdout.includes(successor), 'missing successor: ' + proc.stderr.trim().slice(0, 240))
  const meta = JSON.parse(proc.stderr.trim().split('\n').at(-1))
  if (i >= warmups) hooks.push({ total, service: meta.service_ms, rank: meta.inference_ms })
}
const end = await hosted({ cwd, query, host: 'cli', slot: 'R' })
assert.equal(end.response.headEventHash, head, 'head changed during the benchmark')
console.log(JSON.stringify({ version, head, columns: ['p50_ms', 'p95_ms', 'max_ms'],
  resident: summarize(resident), hook: summarize(hooks) }, null, 2))
