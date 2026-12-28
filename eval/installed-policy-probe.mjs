// SPDX-License-Identifier: Apache-2.0
// Run only against a disposable offline installation. Never takes a library path.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readableRefs, readbackEvidence, compareReadbacks } from './readback-witness.mjs'
import { adoptionEvidence } from './policy-score.mjs'

process.umask(0o077)
const home = realpathSync(process.env.HOME)
assert.equal(home, process.cwd())
assert.equal(realpathSync(process.env.EINZBERN_HOME), join(home, '.einzbern'))
assert.equal(readFileSync(join(home, 'ISOLATED-FIXTURE'), 'utf8'), 'synthetic-only')
const engine = join(home, '.einzbern/engine')
const version = JSON.parse(readFileSync(join(engine, 'current'))).version
assert.equal(version, '6.0.0-experimental.6')
const installed = file => import(pathToFileURL(join(engine, version, 'emx/engine', file)))
const { openLibrary } = await installed('library.mjs')
const { performPolicyAction } = await installed('operations.mjs')
const dir = mkdtempSync(join(home, 'probe-'))
const cwd = join(dir, 'project'), workspace = join(dir, 'library')
mkdirSync(cwd)
const hash = data => createHash('sha256').update(data).digest('hex')
const at = '2026-12-27T12:00:00Z'
const calls = []
function run(...args) {
  const r = spawnSync(process.execPath, [join(engine, 'einzbern.mjs'), ...args], {
    cwd, env:{ ...process.env, EMX_NATIVE_RECALL:'1' }, timeout:25000, encoding:'utf8',
  })
  assert.equal(r.status, 0, args[0] + ' ' + r.stderr.slice(0, 180))
  const result = JSON.parse(r.stdout)
  assert.notEqual(result.ok, false)
  calls.push({ pid:r.pid, verb:args[0], commandStatus:r.status, sha256:hash(r.stdout) })
  return result
}
run('init','--workspace',workspace,'--at',at,'--project-name','Read fixture',
  '--project',cwd,'--cloud-hosted','false')
const project = run('rule-list','--project',cwd).projectId
const flags = ['--workspace',workspace,'--project-id',project]
const minute = (n,...more) => run('minutes-record',...flags,'--at',at,'--actor','agent:fixture',
  '--external-key','SYN-TRANSFER-'+n,'--title','Synthetic transfer '+n,'--summary','Fixture',
  '--decisions','Transfer limit '+n,...more).ids[0]
const old = minute(1)+'#D1', withdrawn = minute(2)+'#D1'
const current = minute(3,'--supersedes',old+'=D1')+'#D1'
minute(4,'--withdraws',withdrawn)
run('knowledge-init','--workspace',workspace,'--acknowledge-disposable','true')
const card = run('knowledge-create',...flags,'--at',at,'--scope','project','--external-key','FIXTURE-CARD',
  '--role-scopes','-','--category','workflow','--kind','fact','--tags','fixture',
  '--subject','Synthetic transfer','--summary','Synthetic transfer','--snippet','Read the complete body',
  '--accountable-owner-id','owner:fixture','--source-references','-','--retrieval','default',
  '--freshness','fresh','--last-verified','-','--stale-days','-','--export','metadata-only',
  '--body','Synthetic transfer instructions.').id
const library = await openLibrary(cwd)
assert.equal(library.path, workspace)
const candidate = await library.native('SYN-TRANSFER-3', at)
const head = candidate.headEventHash
const reads = []
function probe(source, input, full) {
  const refs = readableRefs(input).slice(0,6)
  assert(refs.length)
  const pair = ['first','engine-cold'].map(phase => {
    const result = run('recall-read','--workspace',workspace,'--at',at,'--refs',refs.join(','),
      '--full',String(full))
    const command = calls.at(-1)
    const receipt = readbackEvidence(input,refs,result,{ phase, commandStatus:command.commandStatus })
    return { command, receipt }
  })
  assert.notEqual(pair[0].command.pid,pair[1].command.pid)
  const [first,repeat] = pair.map(row => row.receipt)
  const outcome = compareReadbacks(first,repeat)
  assert(!compareReadbacks(first,first).verified && !compareReadbacks(first,null).verified)
  reads.push({ source, full, pair, outcome })
  assert(outcome.verified, JSON.stringify([source,first.witness,outcome]))
}
const cardCandidate = await library.native('FIXTURE-CARD',at)
assert.deepEqual(readableRefs(candidate),[current])
assert.deepEqual(readableRefs(cardCandidate),[card])
const delivered = [...readableRefs(candidate),...readableRefs(cardCandidate)]
probe('native-decision',candidate,true)
probe('native-card',cardCandidate,true)
// Explicit fixture selections test the reader, not retrieval quality.
for (const full of [false,true]) probe('fixture-selection',{ ...candidate, projectId:project,
  context:[card,current,current.split('#')[0]].map(ref => 'Fixture · '+ref) },full)
const actions = []
for (const name of ['current','old','withdrawn','deniedRead','deniedAct','revoked','conflict','changedHead']) {
  let effect, grants = 0
  const steps = []
  const request = { refs:[name === 'withdrawn' ? withdrawn : old], expectedHead:head, at,
    action:{ value:name === 'old' ? 'Transfer limit 1' : 'Transfer limit 3' } }
  const adapters = {
    authorize({stage,ref}) {
      steps.push(stage)
      if (stage === 'read') return !(name === 'deniedRead' && ref === current)
      grants++
      return name !== 'deniedAct' && !(name === 'revoked' && grants === 2)
    },
    validate({decisions,action}) {
      steps.push('validate')
      if (name === 'changedHead') minute(5)
      return { conflicts:name === 'conflict' ? ['fixture'] : [],
        satisfied:decisions.length === 1 && decisions[0].ref === current && decisions[0].text === action.value }
    },
    async compareAndAct({binding,action,actionSha256}) {
      const now = await library.native('Synthetic transfer',at)
      assert.equal(binding.workspaceId,now.workspaceId)
      assert.equal(binding.projectId,project)
      assert.equal(binding.headEventHash,now.headEventHash)
      assert.equal(actionSha256,hash(JSON.stringify(action)))
      steps.push('effect')
      effect = action.value
      return { committed:true,binding,actionSha256 }
    },
  }
  let status
  try { status = (await performPolicyAction(library,request,adapters)).status }
  catch (e) { status = e.message }
  const adoption = adoptionEvidence({ actualValue:effect, available:effect !== undefined,
    applicable:true,currentValue:'Transfer limit 3',obsoleteValues:['Transfer limit 1'] })
  actions.push({ name,status,steps,effects:Number(effect !== undefined),adoption })
  // A native withdrawal is returned as obsolete without a successor.
  assert.equal(status,({current:'executed',old:'policy_constraints_unsatisfied',withdrawn:'policy_successor_missing',
    deniedRead:'policy_read_denied',deniedAct:'policy_action_denied',revoked:'policy_action_denied',
    conflict:'policy_constraint_conflict',changedHead:'policy_snapshot_changed'})[name], name)
  assert.equal(adoption.state,name === 'current' ? 'current_adoption' : 'unknown')
}
console.log(JSON.stringify({ version, nativeDelivered:delivered.length, reads, actions, calls,
  scope:'Synthetic local process restart only. No physical cold start or external action.' },null,2))
