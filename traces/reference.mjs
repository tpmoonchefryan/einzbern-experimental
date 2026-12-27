// SPDX-License-Identifier: Apache-2.0
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { consent } from './consent.mjs'
import { countReferences } from './reference-counts.mjs'

// The command returns a response on its own authority. It cannot prove
// which earlier recall produced the refs, or what the caller did with them.
export function beginReference() {
  const root = homedir()
  const device = join(root, '.einzbern')
  const directory = join(root, '.local/share/emx')
  const enabled = () => (!process.env.EINZBERN_HOME || process.env.EINZBERN_HOME === device) &&
    !existsSync(join(device, 'user-disabled'))
  if (!enabled()) return
  const generation = consent(directory)
  const debug = process.env.EMX_DIAGNOSTIC === '1'
  if (!debug && !generation) return
  const allowed = () => !!generation && enabled() && consent(directory) === generation
  let finished = false
  return async (references, response, json) => {
    if (finished) return
    finished = true
    try {
      if (!enabled() || (!debug && !allowed()) || response?.schemaVersion !== 'tcrn.recall-read.v1' ||
          response.reasonCode !== 'RECALL_READ_READY' || typeof response.full !== 'boolean' ||
          !Array.isArray(references) || !references.length || !Array.isArray(response.records) ||
          response.records.length !== references.length || references.some(({ ref, kind }, i) =>
            ref !== response.records[i]?.ref || kind !== response.records[i]?.kind)) return
      const metrics = { requested:references.length, bytes:Buffer.byteLength(json),
        ...countReferences(response.records, response.full) }
      if (debug) process.stderr.write(JSON.stringify({ slot:'readback', ...metrics }) + '\n')
      if (!allowed()) return
      const { Journal } = await import('./store.mjs')
      const journal = new Journal(directory, 1, allowed)
      try { journal.recordReference(metrics) } finally { journal.close() }
    } catch { /* A missing optional receipt cannot change a completed CLI read. */ }
  }
}
