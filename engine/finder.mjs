// Only Finder's regular, single-link Bud1 file is transport metadata.
// Never discard unknown names, invalid metadata or an unbounded file.
export async function finderMetadata(directory) {
  const fs = await import('node:fs/promises')
  const { constants } = await import('node:fs')
  const { join } = await import('node:path')
  const path = join(directory, '.DS_Store')
  const original = await fs.lstat(path)
  if (!original.isFile() || original.nlink !== 1 || original.size < 32 || original.size > 1048576) return false
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const now = await file.stat()
    if (now.ino !== original.ino || now.dev !== original.dev || now.size !== original.size) return false
    const head = Buffer.alloc(16)
    if ((await file.read(head, 0, 16, 0)).bytesRead !== 16) return false
    return head.readUInt32BE() === 1 && head.toString('ascii', 4, 8) === 'Bud1' &&
      head.readUInt32BE(8) + head.readUInt32BE(12) <= now.size
  } finally {
    await file.close()
  }
}
