// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, lstatSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from 'node:fs'
import { labEntry, labPath, labRoot } from '../engine/lab.mjs'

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
  } finally { process.env = env; scratch.remove() }
})
