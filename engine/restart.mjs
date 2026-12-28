// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { requireValue } from '../runtime/contract.mjs'
import { prepare, publication } from './generation.mjs'
import { createBodyReader } from './reader-bodies.mjs'

// The sealed record is a disposable, project-scoped result of a previous
// full warm, never an engine snapshot or a substitute for a current proof.
// Sixteen direct-mapped slots bound storage without a manifest or a sweep.
const maxBytes = 16 * 1024 * 1024
const lifetime = 24 * 60 * 60 * 1000
const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest()
const owned = st => st.uid === process.getuid() && (st.mode & 0o077) === 0
const regular = st => owned(st) && st.isFile() && st.nlink === 1

function readPrivate(path, min, max) {
  const before = lstatSync(path)
  requireValue(regular(before) && before.size >= min && before.size <= max, 'unsafe_cache')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const matches = st => regular(st) && before.dev === st.dev && before.ino === st.ino &&
      before.size === st.size && before.ctimeMs === st.ctimeMs
    requireValue(matches(fstatSync(fd)), 'unsafe_cache')
    const data = Buffer.allocUnsafe(before.size)
    let offset = 0
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset)
      requireValue(n > 0, 'unsafe_cache')
      offset += n
    }
    requireValue(matches(fstatSync(fd)) && matches(lstatSync(path)), 'unsafe_cache')
    return data
  } finally { closeSync(fd) }
}

function replace(path, data) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current) requireValue(regular(current), 'unsafe_cache')
  const temp = path + '.' + randomBytes(12).toString('hex')
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, data) } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* discard only our own temporary */ }
    throw error
  }
}

function derive(path, proof, context, create) {
  if (create) {
    try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  // The complete source bytes must still be readable, descriptor by
  // descriptor. Neither this digest nor the derived key goes into the file.
  return hkdfSync('sha256', readPrivate(path, 32, 32), proof.contentDigest(), context, 32)
}

function current(data, binding, proof, since, now) {
  return Number.isSafeInteger(since) && now >= since && now - since <= lifetime &&
    (data.expires === null || (Number.isFinite(data.expires) && data.expires >= now)) &&
    data.epoch === proof.key && data.workspaceId === binding.libraryId &&
    data.projectId === binding.entry.projectId && data.header.workspaceId === binding.libraryId &&
    data.header.governanceReview?.targetProjectId === data.projectId &&
    data.header.governanceReview.reasonCode !== 'GOVERNANCE_INCOMPLETE' &&
    Boolean(data.header.headEventHash) && Array.isArray(data.pool) && proof()
}

export function restartRecord(directory, version, binding, proof) {
  const { libraryId, libraryPath, entry } = binding
  const scope = [libraryId, libraryPath, entry.projectId, entry.projectPath, proof.user]
  const context = digest(['emx.restart.v1', version, ...scope, proof.key])
  const secret = join(directory, 'restart.key')
  const file = join(directory, 'restart-' + digest(scope).toString('hex')[0] + '.sealed')
  function local() {
    const dir = lstatSync(directory)
    return dir.isDirectory() && owned(dir) && realpathSync(directory) === directory &&
      [libraryPath, proof.user].every(root => root && directory !== root && !directory.startsWith(root + sep))
  }
  return {
    restore() {
      try {
        if (!local()) return
        const raw = readPrivate(file, 61, maxBytes)
        if (!context.equals(raw.subarray(0, 32))) return
        const key = derive(secret, proof, context, false)
        const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(32, 44), { authTagLength: 16 })
        cipher.setAAD(context)
        cipher.setAuthTag(raw.subarray(44, 60))
        const plain = Buffer.concat([cipher.update(raw.subarray(60)), cipher.final()])
        const { since, data } = JSON.parse(plain.toString('utf8'))
        const valid = (now = Date.now()) => current(data, binding, proof, since, now)
        if (!valid()) return
        const generation = prepare({ ...data, root: libraryPath, expires: data.expires ?? Infinity }, valid)
        // A native R fallback consumes this view directly. Bind a fresh,
        // lazy reader to the current proof, never to a saved body cache.
        generation.readBatch = createBodyReader(generation, { proof })
        return generation
      } catch { return undefined }
    },
    save(generation, since) {
      try {
        if (!local() || !generation.valid()) return false
        const data = publication(generation)
        const plain = Buffer.from(JSON.stringify({ since, data }))
        if (plain.length + 60 > maxBytes || !current(data, binding, proof, since, Date.now())) return false
        const key = derive(secret, proof, context, true)
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        cipher.setAAD(context)
        const payload = Buffer.concat([cipher.update(plain), cipher.final()])
        if (!generation.valid() || !local()) return false
        replace(file, Buffer.concat([context, iv, cipher.getAuthTag(), payload]))
        return true
      } catch { return false }
    },
  }
}

// No Linux lab, network volume, small workspace or oversized source incurs
// additional disk IO. Only a warm request can populate this optional record.
export function localRestart(directory, version, binding, proof) {
  try {
    if (process.platform === 'darwin' && process.env.EMX_RESTART_CACHE !== '0' &&
        proof.bytes >= 16 * 1024 * 1024 && proof.bytes <= 1024 ** 3 && statfsSync(directory).type === 0x1a)
      return restartRecord(directory, version, binding, proof)
  } catch { /* a missing cache must never change engine authority */ }
}
