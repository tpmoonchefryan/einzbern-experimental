import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const profiles = [...new Set((process.env.EMX_DSH_PROFILES || 'web').split(','))]
assert(profiles.every(name => /^[a-z0-9][a-z0-9_-]*$/iu.test(name)), 'invalid DSH profile')
const extension = '\n# E+M Experimental. Allow the first validated Ether read after a restart.\n' +
  '- id: mana-orchestrate\n  config:\n    timeoutMs: 15000\n'
const checksum = text => createHash('sha256').update(text).digest('hex')
const read = path => readFileSync(path, 'utf8')

// Use the profile's own last patch layer. Never edit the installed package,
// replace a personal setting or take ownership of another plugin's config.
export function planProfile(home, profile, backup) {
  assert(profiles.includes(profile))
  const root = join(home, '.dsh/profiles', profile)
  const pkg = join(root, 'package.json')
  const bundle = join(root, 'node_modules/dsh-mana-orchestrate')
  if (!existsSync(pkg) || !existsSync(bundle) ||
      !JSON.parse(read(pkg)).dsh?.profile?.bundles?.includes('dsh-mana-orchestrate')) return
  const yaml = createRequire(pkg)('js-yaml')
  const insert = yaml.load(read(join(bundle, 'cordis.patch.yml')))
  assert(insert.some(row => row.insert?.some(item =>
    item.id === 'mana-orchestrate' && item.name === 'dsh-mana-orchestrate')))
  const path = join(root, 'cordis.patch.yml')
  const stat = lstatSync(path)
  assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid())
  const before = read(path)
  const entries = yaml.load(before)
  if (entries.some(row => row.id === 'mana-orchestrate')) return
  const after = before + extension
  const parsed = yaml.load(after)
  assert.deepEqual(parsed.slice(0, -1), entries)
  assert.deepEqual(parsed.at(-1), { id: 'mana-orchestrate', config: { timeoutMs: 15000 } })
  const saved = join(backup, 'dsh-' + profile + '.yml')
  writeFileSync(saved, before, { flag: 'wx', mode: 0o600 })
  return { profile, path, saved, mode: stat.mode & 0o777, before: checksum(before), after: checksum(after) }
}

export function applyProfile(plan, restore = false) {
  const original = read(plan.saved)
  const stat = lstatSync(plan.path)
  assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid())
  assert.equal(checksum(original), plan.before)
  const wanted = restore ? plan.before : plan.after
  const current = checksum(read(plan.path))
  if (current === wanted) return
  if (restore && current !== plan.after) {
    console.error('Preserved a locally edited DSH profile: ' + plan.profile)
    return
  }
  assert.equal(current, restore ? plan.after : plan.before)
  const text = restore ? original : original + extension
  assert.equal(checksum(text), wanted)
  const temp = plan.path + '.emx-' + randomUUID()
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  chmodSync(temp, plan.mode)
  assert.equal(checksum(read(plan.path)), current)
  renameSync(temp, plan.path)
  assert.equal(checksum(read(plan.path)), wanted)
}

export function configureProfiles(home, backup) {
  const manifest = join(backup, 'dsh.json')
  const plans = existsSync(manifest) ? JSON.parse(read(manifest)) :
    profiles.map(name => planProfile(home, name, backup)).filter(Boolean)
  if (!existsSync(manifest)) writeFileSync(manifest, JSON.stringify(plans) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    for (const plan of plans) applyProfile(plan)
  } catch (error) {
    restoreProfiles(backup)
    throw error
  }
  return plans.map(item => item.profile)
}

export function restoreProfiles(backup) {
  const manifest = join(backup, 'dsh.json')
  if (!existsSync(manifest)) return
  for (const plan of JSON.parse(read(manifest))) {
    if (existsSync(plan.path)) applyProfile(plan, true)
  }
}
