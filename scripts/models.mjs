// SPDX-License-Identifier: Apache-2.0
// Offline model selection is independent of the engine pointer. Changing an
// active deployment requires detaching it first, just like an engine update.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { compatible, installedModels, modelState, select, selection } from '../runtime/model-state.mjs'
import { smoke } from '../runtime/install-models.mjs'
import { verifyTree } from '../runtime/model-files.mjs'

const [command = 'status', version, ...extra] = process.argv.slice(2)
assert(['status', 'verify', 'use', 'rollback'].includes(command) &&
  (command === 'use') === Boolean(version) && !extra.length, 'status | verify | use VERSION | rollback')
const home = resolve(process.env.EINZBERN_HOME || join(homedir(), '.einzbern'))
const current = selection(home)
if (command === 'status') {
  console.log(JSON.stringify({ ...current, installed: !!installedModels(home) }))
} else {
  const next = command === 'rollback' ? current.previous : version ?? current.active
  const selected = compatible.find(item => item.version === next)
  assert(next === 'rules' || selected, 'incompatible model')
  const { run, root, python } = modelState(home, selected)
  if (command !== 'verify') assert(!existsSync(join(root, 'active.json')) && !existsSync(join(root, 'memory.sock')),
    'detach service before changing models')
  let probes = []
  if (selected) {
    await verifyTree(run, selected)
    probes = await smoke(run, python, selected)
  }
  console.log(JSON.stringify({ ...select(home, next), probes }))
}
