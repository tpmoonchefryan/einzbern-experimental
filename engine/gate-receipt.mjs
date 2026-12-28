// SPDX-License-Identifier: Apache-2.0
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../.baselines/einzbern/dist/build/packages/core/src/atomic-file.js'
import { gateFileSha256, gateRunIdShape } from '../.baselines/einzbern/dist/build/packages/core/src/gate-reuse.js'
import { isGateRunRecord } from '../.baselines/einzbern/dist/build/packages/core/src/gate-run-record.js'
import { gateRunsDirectory } from '../.baselines/einzbern/dist/build/packages/core/src/gates-run.js'
import { canonicalJson, canonicalSha256 } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

const schemaVersion = 'einzbern.scoped-gate-receipt.v1'
const invalid = () => {
  const remedy = 'Run the complete gate scope again with the current work, candidate and baselines.'
  throw Object.assign(new Error('Gate receipt or original output is unavailable or changed.'), {
    reasonCode: 'WORK_DONE_GATES_NOT_COVERED', details: { remedy },
  })
}

async function regular(directory, name) {
  const path = join(directory, name)
  if (await realpath(path) !== path || !(await lstat(path)).isFile()) invalid()
  return path
}

async function json(directory, name) {
  const raw = await readFile(await regular(directory, name), 'utf8')
  const value = JSON.parse(raw)
  if (canonicalJson(value) !== raw) invalid()
  return value
}

// Compare to the process stream or verified reuse proof before exposing
// PRIOR, at receipt publication and again on reuse and final validation.
export async function checkedOutput(directory, runId, result) {
  try {
    const [id, name, ...extra] = result.outputFile.split('/')
    if (result.truncated || !gateRunIdShape.test(id) || !/^\d+-[a-zA-Z0-9._-]+\.log$/u.test(name) || extra.length ||
        (result.verification?.mode !== 'reused' && id !== runId) ||
        result.ok !== (result.exitCode === 0 && !result.timedOut && result.signal === null)) invalid()
    const file = await regular(directory, result.outputFile)
    const digest = await gateFileSha256(file)
    if (digest !== result.scopeOutputSha256 || (await lstat(file)).size !== result.outputBytes ||
        (result.verification?.outputSha256 && digest !== result.verification.outputSha256)) invalid()
    return digest
  } catch {
    invalid()
  }
}

async function receipt(directory, run) {
  if (!isGateRunRecord(run) || run.evidenceOnly || !run.involvedScope || !gateRunIdShape.test(run.runId) ||
      !run.gates.length || canonicalJson(run.reds) !== canonicalJson(run.gates.filter(g => !g.ok).map(g => g.name))) invalid()
  const logs = []
  for (const result of run.gates) logs.push(await checkedOutput(directory, run.runId, result))
  return { schemaVersion, runId: run.runId, scope: run.involvedScope, runDigest: canonicalSha256(run), logs }
}

export async function recordReceipt(run) {
  const directory = await realpath(gateRunsDirectory(run.libraryId))
  const record = await receipt(directory, run)
  if (canonicalSha256(await json(directory, run.runId + '.json')) !== record.runDigest) invalid()
  await writeFileAtomic(join(directory, run.runId, 'scope-receipt.json'), canonicalJson(record), { ownerOnly: true })
  return { libraryId: run.libraryId, projectId: run.projectId, runId: run.runId, digest: canonicalSha256(record) }
}

async function readReceipt(directory, id, scope, digest) {
  if (!gateRunIdShape.test(id)) invalid()
  const run = await json(directory, id + '.json')
  if (run.runId !== id || run.involvedScope !== scope) invalid()
  const record = await json(directory, join(id, 'scope-receipt.json'))
  const expected = canonicalSha256(await receipt(directory, run))
  if (canonicalSha256(record) !== expected || (digest !== undefined && digest !== expected)) invalid()
  return run
}

// A reusable proof must originate in a complete, successful, formal run
// of this same scope. An ad hoc run cannot seed it, even with identical argv.
export async function verifiedOrigin(context, proof) {
  try {
    const id = proof.outputFile.split('/')[0]
    const run = await readReceipt(await realpath(context.directory), id, context.gateScope)
    if (run.reds.length || run.projectId !== context.projectId) return false
    return run.gates.some(g => g.ok && g.name === context.gate.name && g.root === context.gate.root &&
      g.verification?.mode === 'executed' && g.verification.inputDigest === proof.inputDigest &&
      g.verification.outputSha256 === proof.outputSha256 && g.outputFile === proof.outputFile)
  } catch {
    return false
  }
}

// The per-Story cursor ties the owner and target runs together. Never search
// backwards to a green run if a later execution stopped, failed or lost a file.
function cursor(owner) {
  return join(gateRunsDirectory(owner.libraryId), 'scope-checkpoints', canonicalSha256(owner) + '.json')
}

export async function checkpoint(owner, value) {
  await mkdir(join(gateRunsDirectory(owner.libraryId), 'scope-checkpoints'), { recursive: true })
  await writeFileAtomic(cursor(owner), canonicalJson({ schemaVersion, owner, ...value }), { ownerOnly: true })
}

export async function readCheckpoint(owner) {
  try {
    const path = cursor(owner)
    const value = JSON.parse(await readFile(path, 'utf8'))
    if (!(await lstat(path)).isFile() || value.schemaVersion !== schemaVersion ||
        canonicalJson(value.owner) !== canonicalJson(owner) || typeof value.release !== 'boolean' ||
        !Array.isArray(value.runs) || !value.runs.length) invalid()
    return value
  } catch (error) {
    if (error.code === 'ENOENT') throw Object.assign(new Error('No formal gate run was recorded for this Story.'), {
      reasonCode: 'WORK_DONE_GATES_NOT_RUN', details: { remedy: 'Run gates-run for the current Story.' },
    })
    invalid()
  }
}

export async function checkedRun(expected, scope, reference, plan) {
  try {
    if (expected?.libraryId !== reference.libraryId || expected?.projectId !== reference.projectId ||
        typeof expected.digest !== 'string') invalid()
    const directory = await realpath(gateRunsDirectory(reference.libraryId))
    let workIds = plan.workIds
    if (expected.batch) {
      const { members, schemaVersion } = expected.batch
      const { libraryId, projectId } = reference
      const ref = { libraryId, projectId }
      if (schemaVersion !== 'einzbern.shared-gate-run.v1' || workIds.length !== 1 ||
          !Array.isArray(members) || members.length < 2) invalid()
      const member = members.find(row => row.workId === workIds[0])
      if (!member || canonicalSha256({ digest: member.digest, reference: ref }) !== scope) invalid()
      workIds = members.map(row => row.workId)
      if (canonicalJson(workIds) !== canonicalJson([...new Set(workIds)].sort())) invalid()
      scope = canonicalSha256({ digest: canonicalSha256(expected.batch), reference: ref })
    }
    const run = await readReceipt(directory, expected.runId, scope, expected.digest)
    if (run.libraryId !== reference.libraryId || run.projectId !== reference.projectId ||
        run.release !== plan.release || run.base !== plan.base || run.declarationsDigest !== plan.declarationsDigest ||
        canonicalJson(run.baseByRoot ?? null) !== canonicalJson(plan.baseByRoot ?? null) ||
        canonicalJson(run.workIds) !== canonicalJson(workIds) || run.gates.length !== plan.gates.length) invalid()
    for (const [i, gate] of plan.gates.entries()) {
      const result = run.gates[i]
      if (expected.batch && (gate.reuse || canonicalJson(gate.matchedWorkIds) !== canonicalJson(plan.workIds))) invalid()
      if (canonicalJson(result.matchedWorkIds) !== canonicalJson(expected.batch ? workIds : gate.matchedWorkIds)) invalid()
      for (const field of ['name', 'root', 'required', 'matched'])
        if (canonicalJson(gate[field]) !== canonicalJson(result[field])) invalid()
      if (!!gate.reuse !== !!result.verification) invalid()
    }
    return run
  } catch {
    invalid()
  }
}
