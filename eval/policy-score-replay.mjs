// SPDX-License-Identifier: Apache-2.0
// Finite 56-case regression only. Run on the Owner CPU instance after the
// coordinator pins a final pair; this file never creates or selects a session.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export function replayCommands(values, manifest) {
  assert(values.kit && values.checked && values.candidate && /^[a-f0-9]{64}$/u.test(values.sha256 ?? '') &&
    values.a100 && values.g4 && values.out, 'explicit offline paths and candidate digest required')
  assert(manifest.schemaVersion === 'emx.policy-score-replay-inputs.v1' && Array.isArray(manifest.groups) && manifest.groups.length === 3 &&
    manifest.groups.reduce((n,group) => n + group.cases.length,0) === 56, 'fixed 56-case manifest required')
  assert.deepEqual(manifest.groups.map(group => group.cases.length), [11,21,24], 'fixed cohorts required')
  assert(new Set(manifest.groups.map(group => group.name)).size === 3 &&
    manifest.groups.every(group => /^[a-z0-9-]+$/u.test(group.name) && ['a100','g4'].includes(group.seal) &&
      new Set(group.cases).size === group.cases.length && group.cases.every(id => Number.isSafeInteger(id) && id >= 0)),
  'invalid replay cohort')
  return manifest.groups.map(group => ({ name:group.name,
    executable:process.execPath,
    args:[resolve(import.meta.dirname,'sealed-replay.mjs'), '--sealed', resolve(values[group.seal]),
      '--run', group.run, '--marker', group.marker, '--trial', group.trial,
      '--interruption', group.interruption, '--cases', group.cases.join(','),
      '--kit', resolve(values.kit), '--checked', resolve(values.checked),
      '--candidate', resolve(values.candidate), '--sha256', values.sha256],
    stdout:resolve(values.out, group.name+'.jsonl'), stderr:resolve(values.out, group.name+'.stderr'),
  }))
}

if (import.meta.main) {
  const { values } = parseArgs({ options:Object.fromEntries([
    ...['manifest','kit','checked','candidate','sha256','a100','g4','out'].map(key => [key,{ type:'string' }]),
    ['plan-only',{ type:'boolean' }],
  ]) })
  assert(values.manifest, 'explicit manifest required')
  const commands = replayCommands(values,JSON.parse(readFileSync(values.manifest,'utf8')))
  if (values['plan-only']) console.log(JSON.stringify(commands))
  else {
    process.umask(0o077)
    mkdirSync(values.out,{ recursive:true })
    const receipts = []
    for (const command of commands) {
      const stdout = openSync(command.stdout,'wx')
      let result, stderr
      try {
        stderr = openSync(command.stderr,'wx')
        result = spawnSync(command.executable,command.args,{ stdio:['ignore',stdout,stderr],
          env:{ ...process.env, UV_OFFLINE:'1', HF_HUB_OFFLINE:'1', OMP_NUM_THREADS:'1', OPENBLAS_NUM_THREADS:'1' } })
      } finally {
        closeSync(stdout)
        if (stderr !== undefined) closeSync(stderr)
      }
      receipts.push({ ...command, status:result.status, signal:result.signal,
        error:result.error?.code ?? null })
      writeFileSync(resolve(values.out,'execution.json'),JSON.stringify(receipts,null,2)+'\n')
      if (result.status !== 0) { process.exitCode = 2; break }
    }
  }
}
