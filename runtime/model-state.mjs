// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validate } from './model-files.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const manifest = readFileSync(new URL('./models.json', import.meta.url))
export const manifestSha256 = digest(manifest)
export const lock = validate(JSON.parse(manifest))
export const requirements = fileURLToPath(new URL('./requirements.lock', import.meta.url))
const envId = digest(readFileSync(requirements))
export function modelState(home, selected = lock) {
  const root = resolve(home) === resolve(homedir(), '.einzbern') ?
    join(homedir(), '.local/share/emx') : join(resolve(home), 'emx')
  const env = join(root, 'cpu-' + envId)
  const python = join(env, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const run = join(root, 'models', selected.sha256)
  return { root, env, python, run, selected }
}

// Only a lock shipped by this engine may select a data directory. For later
// releases retain compatible previous manifests in the signed engine tree.
export const compatible = [lock, ...JSON.parse(readFileSync(new URL('./compatible-models.json', import.meta.url))).map(validate)]

function choice(home) {
  const { root } = modelState(home)
  const file = join(root, 'selection-' + lock.sha256 + '.json')
  const selection = existsSync(file) ? JSON.parse(readFileSync(file)) : { active: lock.version, previous: 'rules' }
  assert([selection.active, selection.previous].every(id => id === 'rules' || compatible.some(m => m.version === id)))
  return { ...selection, file }
}

export function installedModels(home) {
  const { active } = choice(home)
  const selected = compatible.find(m => m.version === active)
  if (!selected) return null
  const state = modelState(home, selected)
  return existsSync(state.run) && existsSync(state.python) ? state : null
}

export function selection(home) {
  const { active, previous } = choice(home)
  return { active, previous, available: compatible.map(m => m.version) }
}

export function select(home, version) {
  const { active, file } = choice(home)
  assert(version === 'rules' || compatible.some(m => m.version === version), 'incompatible model')
  if (version !== active) {
    const temp = file + '.' + randomUUID()
    writeFileSync(temp, JSON.stringify({ active: version, previous: active }) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  }
  return selection(home)
}

export function indexRevision(slot, selected = lock) {
  const name = slot === 'W' ? 'w.onnx' : 'frozen.onnx'
  return selected.files.find(item => item.name === name).sha256
}
