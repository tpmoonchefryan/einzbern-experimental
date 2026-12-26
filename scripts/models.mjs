import { copyFileSync, constants, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { dependencies } from '../runtime/resident.mjs'
import { local, runId, verifyFiles } from '../runtime/antigravity.mjs'

process.umask(0o077)
const state = join(homedir(), '.local/share/emx')
const target = join(state, runId)
const files = [...new Set(['r1', 'w1', 'timing'].flatMap(dependencies))]
const run = process.env.EMX_RUN
await verifyFiles(run, files)
for (const file of ['SHA256SUMS', ...files]) {
  const to = join(target, file)
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  if (!existsSync(to)) copyFileSync(join(run, file), to, constants.COPYFILE_EXCL)
}
await verifyFiles(target, files)
if (!existsSync(join(state, 'index.sqlite')) && existsSync(join(local, 'index.sqlite'))) {
  const { DatabaseSync, backup } = await import('node:sqlite')
  const source = new DatabaseSync(join(local, 'index.sqlite'), { readOnly: true })
  try {
    await backup(source, join(state, 'index.sqlite'))
  } finally {
    source.close()
  }
}
console.log({ runId, files: files.length })
