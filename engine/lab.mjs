// SPDX-License-Identifier: Apache-2.0
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { requireValue } from '../runtime/contract.mjs'

// Linux O_PATH pins the inode without opening a data stream, including
// when the directory entry changed since lstat. Never follow a final link.
function mountId(path, entry, lab) {
  let fd
  try {
    fd = openSync(path, 0x200000 /* O_PATH */ | constants.O_NOFOLLOW)
  } catch (error) {
    // An entry seen by lstat can disappear before open. Only an already
    // admitted lab can restart the inventory. This never grants access.
    if (lab && error.code === 'ENOENT') throw Error('snapshot_changed')
    throw error
  }
  try {
    const st = fstatSync(fd, { bigint: true })
    const id = /^mnt_id:[ \t]+([0-9]+)$/mu.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1]
    // Check the *opened* inode and its mount before classifying a race.
    // A new file, unlink, or directory link-count change invalidates this
    // proof. A foreign mount, link, owner or different mode is still fatal.
    requireValue(id && st.uid === entry.uid && st.mode === entry.mode &&
      (st.isDirectory() || (st.isFile() && st.nlink <= 1n)), 'outside_linux_lab')
    const sameNode = st.dev === entry.dev && st.ino === entry.ino
    if (lab) requireValue(id === lab.mount &&
      (st.dev === lab.dev || (lab.overlay && st.isFile())), 'outside_linux_lab')
    else requireValue(sameNode, 'outside_linux_lab')
    // A concurrent unlink can already report zero links at lstat. Never
    // admit such an inode even when both observations happen to agree.
    requireValue(sameNode && st.nlink > 0n && st.nlink === entry.nlink, 'snapshot_changed')
    return id
  } finally { closeSync(fd) }
}

// Only regular files on overlayfs may differ in st_dev. Even on matching
// devices a nested bind mount is a different mount and is not admitted.
export function labEntry(lab, path, st) {
  requireValue(path.startsWith(lab.root + '/') && st.uid === BigInt(process.getuid()) &&
    (st.isDirectory() || (st.isFile() && st.nlink <= 1n)) &&
    (st.dev === lab.dev || (lab.overlay && st.isFile())), 'outside_linux_lab')
  mountId(path, st, lab)
}

// A synthetic Linux device must be a private local directory, never a
// mounted user library. Admission is separate from the per-read inventory.
export function labRoot(device, root = process.env.EMX_LAB_HOME) {
  const cloud = typeof root === 'string' && /^\/content\/[a-z0-9_-]{6,48}\/[0-9]{1,8}\/emx-lab-[a-zA-Z0-9_-]{6,64}$/u.test(root)
  requireValue(typeof root === 'string' && (cloud || /^\/tmp\/emx-lab-[a-zA-Z0-9_-]{6,64}$/u.test(root)) &&
    root === homedir() && process.env.EINZBERN_HOME === device && device === join(root, '.einzbern') &&
    realpathSync(root) === root, 'isolated_linux_home_required')
  const st = lstatSync(root, { bigint: true })
  requireValue(st.isDirectory() && st.uid === BigInt(process.getuid()) && (st.mode & 0o077n) === 0n,
    'private_linux_home_required')
  // ext*, overlayfs, tmpfs, XFS. No FUSE, Drive, shared or network filesystems.
  const fsType = statfsSync(root).type >>> 0
  requireValue([0xef53, 0x794c7630, 0x01021994, 0x58465342].includes(fsType),
    'unsupported_volume')
  const mount = mountId(root, st)
  if (cloud) {
    for (const path of [dirname(root), dirname(dirname(root))]) {
      const parent = lstatSync(path, { bigint: true })
      requireValue(parent.isDirectory() && parent.uid === st.uid && parent.dev === st.dev &&
        (parent.mode & 0o077n) === 0n && mountId(path, parent) === mount, 'private_linux_home_required')
    }
    requireValue(mountId('/content', lstatSync('/content', { bigint: true })) === mount, 'outside_linux_lab')
  }
  return { root, dev: st.dev, overlay: fsType === 0x794c7630, mount }
}

export function labPath(lab, path) {
  requireValue(path.startsWith(lab.root + '/') && realpathSync(path) === path, 'outside_linux_lab')
  labEntry(lab, path, lstatSync(path, { bigint: true }))
}
