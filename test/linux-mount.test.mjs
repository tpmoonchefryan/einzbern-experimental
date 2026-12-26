// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, lstatSync, mkdirSync, mkdtempDisposableSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { labEntry, labPath, labRoot } from '../engine/lab.mjs'
import { recover } from '../hosts/recovery.mjs'

function restoreHome(env) {
  for (const key of ['HOME', 'EMX_LAB_HOME', 'EINZBERN_HOME']) {
    if (Object.hasOwn(env,key)) process.env[key]=env[key]
    else delete process.env[key]
  }
}

test('Linux lab admits split overlay inodes only on the same mount', { skip: process.platform !== 'linux' }, () => {
  const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
  const root = scratch.path
  const env = { ...process.env }
  try {
    process.env.HOME = process.env.EMX_LAB_HOME = root
    const device = process.env.EINZBERN_HOME = root + '/.einzbern'
    mkdirSync(device)
    const lab = labRoot(device)
    labPath(lab, device)
    const file = device + '/f'
    writeFileSync(file, 'ok')
    const st = lstatSync(file, { bigint: true })
    const overlay = { ...lab, dev: st.dev + 1n, overlay: true }
    labEntry(overlay, file, st)
    const rejects = (l, p, entry = lstatSync(p, { bigint: true })) =>
      assert.throws(() => labEntry(l, p, entry), /outside_linux_lab/)
    rejects({ ...overlay, overlay: false }, file)
    rejects({ ...lab, mount: 'missing' }, file)
    rejects({ ...overlay, dev: lab.dev + 1n }, device)
    rejects({ ...overlay, root: '/dev', dev: lstatSync('/dev/shm', { bigint: true }).dev }, '/dev/shm', lstatSync('/dev/shm', { bigint: true }))
    symlinkSync(file, device + '/s')
    rejects(lab, device + '/s')
    linkSync(file, device + '/h')
    rejects(lab, file)
    rejects(lab, file, st)
  } finally { restoreHome(env); scratch.remove() }
})

test('only a safe local replacement permits a fresh proof, never reuse the stale inode',
  { skip: process.platform !== 'linux' }, async () => {
    const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
    const root = scratch.path, device = root + '/.einzbern'
    const env = { ...process.env }
    try {
      process.env.HOME = process.env.EMX_LAB_HOME = root
      process.env.EINZBERN_HOME = device
      mkdirSync(device)
      const lab = labRoot(device)
      const file = device + '/metadata'
      const stat = p => lstatSync(p, { bigint: true })
      writeFileSync(file, 'old')
      const old = stat(file), parent = stat(device)
      mkdirSync(device + '/child')
      assert.throws(() => labEntry(lab, device, parent), /snapshot_changed/)
      const binding = { libraryId:'lab', libraryPath:device, entry:{ projectId:'p', projectPath:device } }
      let checks = 0
      const run = async ({ mark, checkScope }) => {
        mark('inventory')
        const entry = stat(file)
        if (!checks++) {
          writeFileSync(file + '.tmp', 'new')
          renameSync(file + '.tmp', file)
        }
        labEntry(labRoot(device), file, entry)
        checkScope(binding, { user:root })
        return { ino:entry.ino, diagnostic:{ route:'model' } }
      }
      const res = await recover('warm', run, { pause:async()=>{} })
      assert.equal(checks, 2)
      assert.notEqual(res.ino, old.ino)
      assert.equal(res.ino, stat(file).ino)
      assert.deepEqual(res.diagnostic.retries, ['snapshot_changed'])
      assert.equal(res.diagnostic.retryDetails[0].stage, 'inventory')
      assert.throws(() => labEntry({ ...lab, mount:'other' }, file, old), /outside_linux_lab/)
      const before = stat(file)
      const unlinked = Object.assign(Object.create(before), { nlink:0n })
      assert.throws(() => labEntry(lab, file, unlinked), /snapshot_changed/)
      assert.throws(() => labEntry({ ...lab, mount:'other' }, file, unlinked), /outside_linux_lab/)
      unlinkSync(file)
      assert.throws(() => labEntry(lab, file, before), /snapshot_changed/)
      symlinkSync(device, file)
      assert.throws(() => labEntry(lab, file, before), /outside_linux_lab/)
      await assert.rejects(recover('warm', run, { pause:async()=>assert.fail('unsafe retry') }), /outside_linux_lab/)
      assert.equal(checks, 3)
    } finally { restoreHome(env); scratch.remove() }
  })
