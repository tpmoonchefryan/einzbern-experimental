import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { finderMetadata } from './finder.mjs'
import { resolveLibrary } from '../.baselines/einzbern/dist/build/packages/core/src/registry.js'
import { withWorkspaceWriteLock } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'

const device = process.env.EINZBERN_HOME || join(homedir(), '.einzbern')
const backups = join(homedir(), '.local/share/emx/recovery')
const engine = join(device, 'engine/einzbern.mjs')
const hash = buffer => createHash('sha256').update(buffer).digest('hex')
const assert = (condition, why) => { if (!condition) throw Error(why) }

function command(binary, ...args) {
  return execFileSync(process.execPath, [binary, ...args], { maxBuffer: 64 * 1024 * 1024,
    timeout: 240000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function witness(binary, root) {
  return command(binary, 'snapshot-manifest', '--workspace', root, '--at', new Date().toISOString())
}

function verify(binary, root, manifest) {
  const checked = JSON.parse(command(binary, 'snapshot-verify', '--root', root, '--manifest', manifest))
  assert(checked.reasonCode === 'SNAPSHOT_VERIFIED', 'snapshot verification failed')
}

export function safeTarget(root, path) {
  if (!path || path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('invalid snapshot path')
  const full = resolve(root, path)
  assert(full.startsWith(root + sep), 'path escapes backup')
  return full
}

// Only the witnessed tree goes to a fresh, private directory. Excludes runtime caches.
export function materializeCopy(source, target, data) {
  mkdirSync(target, { mode: 0o700 })
  for (const entry of data.files) {
    const input = safeTarget(source, entry.path)
    const output = safeTarget(target, entry.path)
    const st = lstatSync(input)
    assert(st.isFile() && st.nlink === 1 && st.size === entry.bytes && realpathSync(input) === input, 'source changed')
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
    copyFileSync(input, output, constants.COPYFILE_EXCL)
    assert(hash(readFileSync(output)) === entry.sha256, 'copy mismatch')
  }
}

export async function backup(cwd, binary = engine, prior) {
  const binding = await resolveLibrary(cwd)
  const source = realpathSync(binding.libraryPath)
  const manifest = prior || witness(binary, source)
  const data = JSON.parse(manifest)
  assert(data.workspaceId === binding.entry.libraryId && data.validate.workspace === 'valid' &&
    ['absent', 'valid'].includes(data.validate.knowledge), 'invalid library witness')
  mkdirSync(backups, { mode: 0o700, recursive: true })
  assert(!realpathSync(backups).startsWith(source + sep), 'backup inside source')
  const dir = mkdtempSync(join(backups, 'ether-' + data.version + '-'))
  const receiptPath = join(dir, 'manifest.json')
  writeFileSync(receiptPath, manifest, { mode: 0o600, flag: 'wx' })
  const copy = join(dir, 'Ether')
  materializeCopy(source, copy, data)
  verify(binary, copy, receiptPath)
  // A good file inventory must also replay to the same validated chain and crest.
  assert(witness(binary, copy) === manifest, 'replay differs from original')
  const result = { version: data.version, workspaceId: data.workspaceId, head: data.headEventHash,
    files: data.files.length, bytes: data.files.reduce((n, e) => n + e.bytes, 0),
    validate: data.validate, digest: hash(manifest), verified: true }
  writeFileSync(join(dir, 'verified.json'), JSON.stringify(result) + '\n', { mode: 0o600, flag: 'wx' })
  return { directory: dir, ...result }
}

export async function rehearse(dir, binary = engine) {
  const manifest = readFileSync(join(dir, 'manifest.json'), 'utf8')
  const receipt = JSON.parse(readFileSync(join(dir, 'verified.json'), 'utf8'))
  assert(receipt.verified && hash(manifest) === receipt.digest, 'unverified snapshot')
  const scratch = mkdtempSync(join(backups, 'replay-'))
  const copy = join(scratch, 'Ether')
  materializeCopy(join(dir, 'Ether'), copy, JSON.parse(manifest))
  verify(binary, copy, join(dir, 'manifest.json'))
  assert(witness(binary, copy) === manifest, 'restore replay mismatch')
  return { verified: true, scratch, head: receipt.head, digest: receipt.digest }
}

// Installed CLI operation only. A single Finder file, witnessed in a verified
// backup, can be moved out of the crest. No recursive cleanup or record edits.
export async function quarantine(cwd, dir, actor, digest) {
  assert(actor === 'agent:codex' && realpathSync(dirname(dir)) === realpathSync(backups), 'invalid quarantine request')
  const binding = await resolveLibrary(cwd)
  const root = realpathSync(binding.libraryPath)
  const manifest = readFileSync(join(dir, 'manifest.json'), 'utf8')
  const saved = JSON.parse(readFileSync(join(dir, 'verified.json'), 'utf8'))
  const data = JSON.parse(manifest)
  assert(saved.verified && hash(manifest) === saved.digest && digest === saved.digest &&
    binding.entry.libraryId === data.workspaceId, 'backup required')
  verify(engine, join(dir, 'Ether'), join(dir, 'manifest.json'))
  const entry = data.files.find(f => f.path === 'crest/.DS_Store')
  assert(entry, 'missing Finder witness')
  const folder = join(root, 'crest')
  const path = join(folder, '.DS_Store')
  const out = join(dir, 'quarantine')
  mkdirSync(out, { mode: 0o700 })
  return withWorkspaceWriteLock(root, async locked => {
    assert(locked === root && realpathSync(folder) === folder && !existsSync(join(folder, 'mutation.claim')) &&
      await finderMetadata(folder) && hash(readFileSync(path)) === entry.sha256, 'Finder file changed')
    const isolated = join(out, 'Finder-Bud1')
    renameSync(path, isolated)
    assert(hash(readFileSync(isolated)) === entry.sha256 && !existsSync(path), 'quarantine readback failed')
    const result = { actor, workspace: data.workspaceId, file: entry.path, sha256: entry.sha256, at: new Date().toISOString() }
    writeFileSync(join(out, 'receipt.json'), JSON.stringify(result) + '\n', { mode: 0o600, flag: 'wx' })
    return result
  }, { command: 'emx-quarantine-finder' })
}
