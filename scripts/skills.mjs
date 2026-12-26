// SPDX-License-Identifier: Apache-2.0
// Migrate only recorded, unmodified copies. The engine owns the copy manifest.
import assert from 'node:assert/strict'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { computeInstallTreeDigest } from '../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js'
import { installSkillCopies, verifySkillCopies } from '../.baselines/einzbern/dist/build/packages/core/src/skill-copies.js'

const digest = async dir => (await computeInstallTreeDigest(dir)).sha256
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const legacy = 'aa1fbe138f9d6b76b1c597d83fe8712fa73cd4260fb2273a8ecf176287f04ad2'
const read = path => JSON.parse(readFileSync(path))
async function migrate(command, backup) {
  const device = resolve(process.env.EINZBERN_HOME || join(homedir(), '.einzbern'))
  const engine = join(device, 'engine')
  const { version } = read(join(engine, 'current'))
  assert.equal(import.meta.dirname, join(engine, version, 'emx/scripts'), 'use the active installed engine')
  const source = join(engine, version, 'skill/mana-orchestrate')
  const target = await digest(source)
  const check = await verifySkillCopies({ deviceHome: device })
  assert(check.ok && check.copies.length && new Set(check.copies.map(c => c.actual)).size === 1, 'resolve unmanaged or edited Skills first')
  const previous = check.copies[0].actual
  const hosts = check.copies.map(c => c.host)
  const copies = check.copies.map(c => ({ host: c.host, path: c.path + '-experimental' }))
  const root = join(homedir(), '.local/share/emx/recovery')
  const install = async path => {
    const place = () => installSkillCopies({ source: path, now: new Date().toISOString(), deviceHome: device })
    try { await place() } catch (error) {
      // The engine reserves one backup directory per UTC second. An immediate
      // rollback can share a timestamp with the migration. Never reuse it.
      if (error.reasonCode !== 'SKILL_COPY_BACKUP_EXISTS') throw error
      await delay(1050)
      await place()
    }
    const result = await verifySkillCopies({ deviceHome: device })
    assert(result.ok && result.copies.length === hosts.length)
    for (const item of result.copies) assert.equal(item.actual, await digest(path))
  }
  if (command === 'restore') {
    assert(backup && backup.startsWith(root + '/skills-') && resolve(backup) === backup)
    assert(stat(backup).isDirectory())
    const record = read(join(backup, 'plan.json'))
    const saved = join(backup, 'canonical')
    assert.equal(previous, target)
    assert.equal(record.target, target)
    assert.deepEqual(record.hosts, hosts)
    assert.equal(await digest(saved), record.previous)
    const recover = copies.filter(c => record.retired.includes(c.host))
    for (const c of recover) {
      assert(!stat(c.path))
      assert.equal(await digest(join(backup, c.host)), legacy)
    }
    await install(saved)
    for (const c of recover) renameSync(join(backup, c.host), c.path)
    return { restored: hosts, previous: record.previous }
  }
  assert(!backup && ['plan','migrate'].includes(command))
  const old = copies.filter(c => stat(c.path))
  for (const c of old) {
    assert(stat(c.path).isDirectory() && await digest(c.path) === legacy, 'preserve edited legacy Skill: ' + c.host)
  }
  const plan = { hosts, previous, target, retired: old.map(c => c.host) }
  if (command === 'plan' || previous === target && !old.length) return plan
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(root, 'skills-'))
  const saved = join(dir, 'canonical')
  cpSync(check.copies[0].path, saved, { recursive: true, errorOnExist: true, force: false })
  assert.equal(await digest(saved), previous)
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan), { flag: 'wx' })
  const moved = []
  try {
    for (const c of old) {
      assert.equal(await digest(c.path), legacy)
      renameSync(c.path, join(dir, c.host))
      moved.push(c)
    }
    await install(source)
  } catch (error) {
    for (const c of moved) if (!stat(c.path)) renameSync(join(dir, c.host), c.path)
    const state = await verifySkillCopies({ deviceHome: device })
    if (state.copies.every(c => [previous, target].includes(c.actual))) await install(saved)
    throw error
  }
  return { ...plan, backup: dir }
}
if (import.meta.main) {
  process.umask(0o077)
  assert(process.argv.length <= 4)
  console.log(JSON.stringify(await migrate(process.argv[2] || 'plan', process.argv[3])))
}
