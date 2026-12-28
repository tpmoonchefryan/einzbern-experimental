// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute } from 'node:path'
import { readResident } from './reference.mjs'
import { beginReference } from '../traces/reference.mjs'
import { parseArguments, required, booleanValue } from '../.baselines/einzbern/dist/build/packages/cli/src/cli-args.js'
import { userDisabled } from '../.baselines/einzbern/dist/build/packages/core/src/device-home.js'
import { logRecallCandidateReads } from '../.baselines/einzbern/dist/build/packages/core/src/recall-observation-log.js'
import { assertStrictInstant, canonicalJson } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

// Only the matching request in this invocation's fallback has already tried
// the socket. Never carry a negative result across calls or cache a body.
const fallback = new AsyncLocalStorage()

export async function readFromBundle(request, read = readResident) {
  const prior = fallback.getStore()
  if (prior && prior.workspace === request.workspace && prior.at === request.at &&
      prior.full === request.full && prior.refs.length === request.refs.length &&
      prior.refs.every((ref, i) => ref === request.refs[i])) return
  return read(request)
}

async function parse(args, guards) {
  if (args[0] !== 'recall-read' || args.includes('--help') || args.includes('-h') ||
      process.env.EMX_NATIVE_RECALL === '1' || userDisabled()) return
  // Scope-specific governance and unknown flags must go through the full
  // parser. Reuse its exact validation for the supported subset.
  const values = parseArguments(args.slice(1), ['workspace', 'at', 'refs', 'full'])
  required(values, ['at', 'refs'])
  assertStrictInstant(values.at)
  const references = guards.listValue(values.refs).map(guards.recallReadReference)
  if (!references.length || references.length > 64) return
  const full = booleanValue(values.full, 'full')
  let workspace = values.workspace
  if (workspace === undefined) {
    const { recallBinding } = await import('../engine/recall-binding.mjs')
    workspace = (await recallBinding(process.cwd())).libraryPath
  }
  if (!isAbsolute(workspace)) return
  return { references, request: { workspace, at: values.at, refs: references.map(r => r.ref), full } }
}

export async function dispatchReference(args, guards, runCore, write, read = readResident) {
  const input = await parse(args, guards).catch(() => undefined)
  if (!input) return runCore()
  const { request, references } = input
  const observe = beginReference()
  const result = await read(request)
  if (!result || userDisabled()) return fallback.run(request, runCore)
  const payload = canonicalJson(result)
  guards.assertDeclaredOutputCategory('recall-read', payload)
  write(payload)
  await observe?.(references, result, payload)
  await logRecallCandidateReads(result.workspaceId, result.records.filter(row => row.ok).map(row => row.ref))
}
