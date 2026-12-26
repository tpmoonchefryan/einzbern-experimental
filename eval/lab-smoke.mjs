// SPDX-License-Identifier: Apache-2.0
// Run the installed payload, including the actual CPU worker, on a synthetic library.
// Usage: node eval/lab-smoke.mjs ENGINE.community.tar.gz SHA256 MODEL.tar.zst
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { handoff, simulate, verifyHandoff } from './colab-case.mjs'
import { CHANNEL_VERSION as version } from '../skill/mana-orchestrate/scripts/install.mjs'

process.umask(0o077)
const [archive, sha, models, policy = 'fusion'] = process.argv.slice(2)
assert(['fusion', 'lora', 'assisted'].includes(policy))
assert(archive?.endsWith('.community.tar.gz') && /^[a-f0-9]{64}$/u.test(sha) && models)
const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
const home = realpathSync(scratch.path)
const device = join(home, '.einzbern')
const cwd = join(home, 'work')
const app = join(home, '.local/share/emx')
const library = join(home, 'lab-library')
const cli = join(device, 'engine/einzbern.mjs')
const rt = join(device, 'engine', version, 'emx')
const uv = (...args) => execFileSync('uv', args, { encoding: 'utf8' }).trim()
const env = { PATH: process.env.PATH, HOME: home, EINZBERN_HOME: device, TMPDIR: home,
  EMX_LAB_HOME: home, EMX_DIAGNOSTIC: '1', EMX_RECALL_POLICY: process.argv[5], UV_CACHE_DIR: uv('cache','dir'), UV_PYTHON_INSTALL_DIR: uv('python','dir') }
function call(args, extra = {}, entry = cli, input) {
  const p = spawnSync(process.execPath, [entry, ...args], {
    env: { ...env, ...extra }, cwd, timeout: 180000, encoding: 'utf8', input,
  })
  assert.equal(p.status, 0, args[0] + ': ' + (p.stderr || p.error || p.stdout).toString().slice(-600))
  const diagnostic = p.stderr.trim().split('\n').findLast(s => s.startsWith('{"route"'))
  return { value: JSON.parse(p.stdout), diagnostic: diagnostic ? JSON.parse(diagnostic) : null }
}
const e = (...args) => call(args).value
const now = () => new Date().toISOString()
let service
async function stop() {
  if (service && service.exitCode === null && !service.signalCode) {
    const end = once(service, 'exit')
    service.kill()
    await end
  }
}
try {
  mkdirSync(cwd)
  const install = call(['--archive', resolve(archive), '--sha256', sha, '--model-archive', resolve(models)], {},
    resolve(import.meta.dirname, '../skill/mana-orchestrate/scripts/install.mjs')).value
  assert.equal(install.current.version, version)
  assert.deepEqual(install.models.probes, ['R', 'W', 'T'])
  e('init', '--workspace', library, '--at', now(), '--project-name','Reliability lab', '--project',cwd,'--cloud-hosted','false')
  const p = e('rule-list','--project',cwd).projectId
  const flags = ['--workspace', library, '--project-id',p]
  const record = (verb, ...args) => {
    const result = e(verb,...flags,'--at',now(),'--actor','agent:lab',...args)
    assert(result.localCommitted && result.verifiedReadback)
    return result.ids[0]
  }
  const minute = (n,...args) => record('minutes-record','--external-key','LAB-MIN-'+n,'--title','Contract '+n,
    '--summary','Synthetic contract','--decisions','Use contract '+n,...args)
  const original = minute(1)
  const work = record('work-create','--kind','Initiative','--external-key','LAB-INIT-1',
    '--title','Resolve active decision','--decided-in',original)
  let current = minute(2,'--supersedes',original+'#D1=D1')+'#D1'
  const recall = (route, extra = {}) => {
    const r = call(['recall',...flags,'--at',now(),'--view','candidates','--query','LAB-INIT-1'], extra)
    const text = r.value.context.join('\n')
    assert.equal(r.diagnostic?.route, route, JSON.stringify(r.diagnostic))
    assert(text.includes(work) && text.includes(current) && !text.includes(original+'#D1'))
    assert.equal(r.value.governanceReview.targetProjectId, p)
    assert(Buffer.byteLength(text) <= r.value.perPromptBytes)
    return r.value.headEventHash
  }
  if (process.platform === 'linux') {
    const bad = spawnSync(process.execPath, [join(rt, 'hosts/memory.mjs')], {
      env: { ...env, EMX_LAB_HOME: '' }, cwd, timeout: 5000, encoding: 'utf8',
    })
    assert.notEqual(bad.status,0)
    assert.match(bad.stderr,/isolated_linux_home_required/)
    assert(!existsSync(join(app,'memory.sock')))
  }
  let card
  if (policy !== 'lora') {
    e('knowledge-init', '--workspace', library, '--acknowledge-disposable', 'true')
    const created = e('knowledge-create', ...flags, '--at', now(), '--scope', 'project',
      '--external-key', 'LAB-TRANSFER-AUTH', '--role-scopes', '-', '--category', 'workflow',
      '--kind', 'fact', '--tags', 'transfer', '--subject', handoff.title,
      '--summary', 'Noninteractive Colab CLI setup', '--snippet', 'Select authentication explicitly.',
      '--accountable-owner-id', 'owner:70853def5c3551fa75fec2f8', '--source-references', '-',
      '--retrieval', 'default', '--freshness', 'fresh', '--last-verified', '-', '--stale-days', '-',
      '--export', 'metadata-only', '--body', handoff.body)
    assert(created.localCommitted && created.verifiedReadback)
    card = created.id
  }
  const head = recall('rules-pinned')
  service = spawn(process.execPath, [join(rt,'hosts/memory.mjs')], { env, cwd: app, stdio: ['ignore','ignore','inherit'] })
  for (let i=0; i<120; i++) {
    await sleep(100)
    assert.equal(service.exitCode,null)
    if (existsSync(join(app,'memory.sock')) && e('emx-status').response.serviceReady) break
  }
  const status = e('emx-status').response
  assert(status.serviceReady && status.enabled && !status.telemetry)
  assert.equal(status.readPolicy, policy)
  assert.equal(status.projects.length,0)
  const warm = e('emx-warm','--wait')
  assert(warm.indexReady && warm.head === head)
  if (card) {
    const r = call(['recall', ...flags, '--at', now(), '--view', 'candidates', '--query', handoff.query])
    assert.equal(r.diagnostic.route, 'model')
    assert.equal(r.diagnostic.policy, policy)
    assert.deepEqual(status.writePolicies, { minutes: 'lora', card: 'fusion' })
    const draft = text => call(['emx-advise','card'], {},cli,text).value
    const related = draft('Colab CLI transfer')
    assert.equal(related.diagnostic.policy, 'fusion')
    assert.deepEqual(related.response.suggestions, [card])
    assert.deepEqual(draft('xyznomatch78240').response.suggestions, [])
    if (policy === 'fusion') {
      const unrelated = call(['recall', ...flags, '--at', now(), '--view', 'candidates', '--query', 'xyznomatch78240'])
      assert.deepEqual(unrelated.value.context, [])
    }
    if (policy === 'fusion') assert.equal(r.diagnostic.selection, 'confirmed_tool')
    const line = r.value.context.find(s => s.endsWith(card))
    assert(line && !line.includes('--auth'), JSON.stringify({ card, diagnostic: r.diagnostic, context: r.value.context }))
    const evidence = e('recall-read', '--workspace', library, '--at', now(), '--full', 'true', '--refs', card)
    assert.equal(evidence.headEventHash, head)
    const text = evidence.records[0].record.body
    assert.equal(verifyHandoff(text, handoff.check, simulate), 'preflight_verified')
  }
  assert.equal(recall('model'),head)
  assert.equal(recall('rules-pinned',{EMX_NATIVE_RECALL:'1'}),head)
  const advice = call(['emx-advise','minutes'], {},cli,'Check contract two')
  assert.equal(advice.value.diagnostic.route,'model')
  assert.equal(advice.value.diagnostic.policy, 'lora')
  assert.equal(advice.value.response.headEventHash,head)
  const parallel = await Promise.all(Array.from({ length: 4 }, () =>
    promisify(execFile)(process.execPath, [cli,'recall',...flags,'--at',now(),'--view','candidates','--query','LAB-INIT-1'],
      {env,cwd,encoding:'utf8',timeout:30000})))
  for (const r of parallel) {
    const body = JSON.parse(r.stdout)
    assert.equal(body.headEventHash, head)
    assert(body.context.join(' ').includes(current))
    assert.equal(JSON.parse(r.stderr.trim().split('\n').at(-1)).route,'model')
  }
  const older = current
  current = minute(3,'--supersedes',older+'=D1')+'#D1'
  assert.notEqual(e('emx-warm','--wait').head,head)
  assert.notEqual(recall('model'),head)
  assert.equal(e('emx-event').response.recorded,false)
  assert(!existsSync(join(app,'events.sqlite')))
  // Only this temporary synthetic device opts in. No host events or private text.
  assert.equal(e('emx-telemetry','on').resident,true)
  const event = { session:'synthetic',event_features:{host:'codex',turn_idx:1,turns_since_last_recall:1,
    prev_tool_error:false,error_streak:0,already_shown_count:1,has_recall_output:true,new_min_ids_in_output:1} }
  const shadow = call(['emx-event'],{},cli,JSON.stringify(event)).value.response
  assert(shadow.trace_id && shadow.action==='silent' && shadow.fallback===null)
  assert.equal(e('emx-telemetry','off').resident,false)
  assert.equal(e('emx-event').response.recorded,false)
  await stop()
  recall('rules-pinned')
  console.log(JSON.stringify({version,policy,syntheticHandoff:Boolean(card),platform:process.platform,arch:process.arch,serviceReady:true,
    indexes:warm.indexes,read:'model',write:'model',successorAfterChange:true,offlinePins:true,
    concurrent:parallel.length,shadowT:true,telemetry:false,linuxIsolation:process.platform==='linux' ? 'verified':'not-applicable'}))
} finally {
  await stop()
  scratch.remove()
}
