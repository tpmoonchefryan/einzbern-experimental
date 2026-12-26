// SPDX-License-Identifier: Apache-2.0
// Render only from the committed engine tree. Never run code from a verification target.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CHANNEL_VERSION } from '../skill/mana-orchestrate-experimental/scripts/install.mjs'

const root = resolve(import.meta.dirname, '..')
const id = 'mana-orchestrate-experimental'
const skill = 'skill/' + id + '/'
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 4194304 })
const json = data => Buffer.from(JSON.stringify(data, null, 2) + '\n')
const prefix = '.github/engine-source.json'

function inputs() {
  const commit = git('rev-parse', 'HEAD').toString().trim()
  assert.match(commit, /^[0-9a-f]{40}$/u)
  const files = new Map()
  for (const file of git('ls-tree', '-r', '--name-only', '-z', commit, '--', skill, 'LICENSE', 'NOTICE',
    'THIRD_PARTY_NOTICES.txt', '.gitattributes', 'distribution', 'package.json').toString().split('\0').filter(Boolean)) {
    const data = git('show', commit + ':' + file)
    assert(lstatSync(join(root, file)).isFile() && readFileSync(join(root, file)).equals(data), 'uncommitted ' + file)
    files.set(file, data)
  }
  const pkg = JSON.parse(files.get('package.json'))
  assert.equal(pkg.name, 'einzbern-experimental')
  assert.equal(pkg.version, CHANNEL_VERSION)
  assert.match(pkg.version, /^\d+\.\d+\.\d+-experimental\.\d+$/u)
  const source = { schemaVersion: 'einzbern.helper-source.v1', repository: 'tpmoonchefryan/' + pkg.name,
    commit, renderVersion: pkg.version }
  const output = new Map()
  for (const [file, bytes] of files) {
    if (file.startsWith(skill) || ['.gitattributes', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.txt'].includes(file)) {
      output.set(file, bytes)
    }
  }
  const text = output.get(skill + 'SKILL.md').toString()
  assert.deepEqual(contents(join(root, skill)).sort(),
    [...output.keys()].filter(file => file.startsWith(skill)).map(file => file.slice(skill.length)).sort(),
    'refuse to archive untracked Skill files')
  assert(text.startsWith('---\nname: ' + id + '\n') && text.includes(pkg.version))
  assert(!text.includes('../'), 'Skill references a parent directory')
  assert(output.has(skill + 'references/install.md'))
  output.set('README.md', Buffer.from(files.get('distribution/README.md').toString().replaceAll('{{version}}', pkg.version)))
  output.set('.github/workflows/ci.yml', files.get('distribution/ci.yml'))
  output.set('package.json', json({ name: id, version: pkg.version, private: true, license: pkg.license,
    description: 'Experimental channel for the Mana Orchestrate skill for Einzbern.',
    repository: 'github:tpmoonchefryan/' + id, engines: pkg.engines }))
  output.set(prefix, json(source))
  return { source, output }
}

function contents(dir, relative = '') {
  const found = []
  for (const file of readdirSync(dir)) {
    if (!relative && file === '.git') continue
    const path = join(dir, file)
    const stat = lstatSync(path)
    assert(!stat.isSymbolicLink(), 'unexpected link ' + file)
    if (stat.isDirectory()) found.push(...contents(path, relative + file + '/'))
    else {
      assert(stat.isFile(), 'unexpected file kind')
      found.push(relative + file)
    }
  }
  return found
}

export function pair(mode, target) {
  assert(['render', 'verify'].includes(mode))
  const { source, output } = inputs()
  const dir = resolve(target)
  assert.notEqual(dir, root)
  if (mode === 'render') {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    assert(lstatSync(dir).isDirectory())
    assert.deepEqual(readdirSync(dir).filter(n => n !== '.git'), [], 'render into an empty directory')
    for (const [path, data] of output) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), data, { flag: 'wx' })
    }
  }
  assert(lstatSync(dir).isDirectory())
  assert.deepEqual(contents(dir).sort(), [...output.keys()].sort(), 'unexpected distribution paths')
  for (const [file, bytes] of output) {
    assert(readFileSync(join(dir, file)).equals(bytes), 'generated file differs: ' + file)
    if (file.endsWith('.mjs')) execFileSync(process.execPath, ['--check', join(dir, file)])
  }
  const archiveSha256 = execFileSync(process.execPath,
    [join(root, skill, 'scripts/create-skill-archive.mjs'), '--check'], { encoding: 'utf8' }).trim()
  assert.match(archiveSha256, /^[a-f0-9]{64}$/u)
  return { ok: true, reasonCode: 'HELPER_GENERATED_VERIFIED', source, files: [...output.keys()].sort(), archiveSha256 }
}

if (import.meta.main) {
  const [mode, target, ...extra] = process.argv.slice(2)
  assert(target && !extra.length, 'usage: helper.mjs render|verify DIRECTORY')
  console.log(JSON.stringify(pair(mode, target)))
}
