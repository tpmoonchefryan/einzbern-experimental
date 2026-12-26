// SPDX-License-Identifier: Apache-2.0
import { lstatSync, realpathSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { requireValue } from '../runtime/contract.mjs'

// A synthetic Linux device must be a private local directory, never a
// mounted user library. Admission is separate from the per-read inventory.
export function labRoot(device, root = process.env.EMX_LAB_HOME) {
  requireValue(typeof root === 'string' && /^\/tmp\/emx-lab-[a-zA-Z0-9_-]{6,64}$/u.test(root) &&
    root === homedir() && process.env.EINZBERN_HOME === device && device === join(root, '.einzbern') &&
    realpathSync(root) === root, 'isolated_linux_home_required')
  const st = lstatSync(root)
  requireValue(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0,
    'private_linux_home_required')
  // ext*, overlayfs, tmpfs, XFS. No FUSE, Drive, shared or network filesystems.
  requireValue([0xef53, 0x794c7630, 0x01021994, 0x58465342].includes(statfsSync(root).type >>> 0),
    'unsupported_volume')
  return { root, dev: BigInt(st.dev) }
}

export function labPath(lab, path) {
  requireValue(path.startsWith(lab.root + '/') && realpathSync(path) === path &&
    lstatSync(path, { bigint: true }).dev === lab.dev, 'outside_linux_lab')
}
