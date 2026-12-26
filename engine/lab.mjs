// SPDX-License-Identifier: Apache-2.0
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { requireValue } from '../runtime/contract.mjs'

// Linux O_PATH pins the inode without opening a data stream, including
// when the directory entry changed since lstat. Never follow a final link.
function mountId(path, entry) {
  const fd = openSync(path, 0x200000 /* O_PATH */ | constants.O_NOFOLLOW)
  try {
    const st = fstatSync(fd, { bigint: true })
    const id = /^mnt_id:[ \t]+([0-9]+)$/mu.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1]
    requireValue(id && st.ino === entry.ino && st.dev === entry.dev &&
      st.uid === entry.uid && st.mode === entry.mode && st.nlink === entry.nlink, 'outside_linux_lab')
    return id
  } finally { closeSync(fd) }
}

// Only regular files on overlayfs may differ in st_dev. Even on matching
// devices a nested bind mount is a different mount and is not admitted.
export function labEntry(lab, path, st) {
  requireValue(path.startsWith(lab.root + '/') && st.uid === BigInt(process.getuid()) &&
    (st.isDirectory() || (st.isFile() && st.nlink === 1n)) &&
    (st.dev === lab.dev || (lab.overlay && st.isFile())) &&
    mountId(path, st) === lab.mount, 'outside_linux_lab')
}

// A synthetic Linux device must be a private local directory, never a
// mounted user library. Admission is separate from the per-read inventory.
export function labRoot(device, root = process.env.EMX_LAB_HOME) {
  requireValue(typeof root === 'string' && /^\/tmp\/emx-lab-[a-zA-Z0-9_-]{6,64}$/u.test(root) &&
    root === homedir() && process.env.EINZBERN_HOME === device && device === join(root, '.einzbern') &&
    realpathSync(root) === root, 'isolated_linux_home_required')
  const st = lstatSync(root, { bigint: true })
  requireValue(st.isDirectory() && st.uid === BigInt(process.getuid()) && (st.mode & 0o077n) === 0n,
    'private_linux_home_required')
  // ext*, overlayfs, tmpfs, XFS. No FUSE, Drive, shared or network filesystems.
  const fsType = statfsSync(root).type >>> 0
  requireValue([0xef53, 0x794c7630, 0x01021994, 0x58465342].includes(fsType),
    'unsupported_volume')
  return { root, dev: st.dev, overlay: fsType === 0x794c7630, mount: mountId(root, st) }
}

export function labPath(lab, path) {
  requireValue(path.startsWith(lab.root + '/') && realpathSync(path) === path, 'outside_linux_lab')
  labEntry(lab, path, lstatSync(path, { bigint: true }))
}
