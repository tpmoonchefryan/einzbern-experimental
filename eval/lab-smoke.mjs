// SPDX-License-Identifier: Apache-2.0
// Run the installed payload, including the actual CPU worker, on a synthetic library.
// Usage: node eval/lab-smoke.mjs ENGINE.community.tar.gz SHA256 MODEL.tar.zst
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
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
    assert.equal(r.diagnostic.deliveredCount, r.value.context.length)
    assert.equal(r.diagnostic.deliveredBytes, Buffer.byteLength(text))
    assert.equal(r.diagnostic.empty, false)
    if (route === 'model') assert.equal(r.diagnostic.indexedCount, r.diagnostic.count)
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
  // The packaged W entry must observe the normal disable switch. No live
  // device is involved. Check this before starting the disposable service.
  const marker = join(device, 'user-disabled')
  writeFileSync(marker, '', { flag: 'wx' })
  for (const kind of ['minutes','card']) {
    const disabled = call(['emx-advise',kind],{},cli,'private-sentinel-never-echo')
    assert.equal(disabled.value.reasonCode, 'USER_DISABLED')
    assert.equal(disabled.value.enabled, false)
    assert(!disabled.diagnostic && !JSON.stringify(disabled.value).includes('private-sentinel'))
  }
  unlinkSync(marker)
  const planFile = join(home, 'plan.json')
  writeFileSync(planFile, JSON.stringify({backupGroupId:'7'.repeat(32),hostname:'test',
    selection:[{kind:'setting',key:'injection.perPromptBytes'}]}), {flag:'wx'})
  const plan = e('config-backup-plan', '--project', cwd, '--request', planFile, '--at', now())
  assert.equal(plan.manifest.sourceVersion.engineVersion,version)
  assert.match(plan.manifest.sourceVersion.artifactIdentity.sha256,/^[a-f0-9]{64}$/u)
  // Failed CLI calls must preserve nonzero exit status, including when no service is reachable.
  for (const args of [['emx-advise', 'minutes'], ['emx-advise', 'card'], ['emx-warm', '--wait']]) {
    for (const enabled of ['0', '1']) {
      const p = spawnSync(process.execPath, [cli, ...args], { env: { ...env, EMX_DIAGNOSTIC: enabled },
        cwd, timeout: 15000, encoding: 'utf8', input: 'private-sentinel-never-echo' })
      assert(Number.isInteger(p.status) && p.status !== 0)
      const line = p.stderr.split('\n').find(s => s.startsWith('{"route"'))
      assert.equal(Boolean(line), enabled === '1')
      if (!line) continue
      const diag = JSON.parse(line)
      assert.equal(diag.route, 'error')
      assert.equal(diag.slot, args[0] === 'emx-warm' ? 'warm' : 'W')
      assert.equal(diag.attempts, 1)
      assert.equal(diag.reason, 'ENOENT')
      assert(!line.includes(home) && !line.includes('private-sentinel'))
    }
  }
  const missing = spawnSync(process.execPath, [cli, 'recall', '--workspace', join(home,'absent-library'),
    '--project-id', p, '--query', 'private-sentinel-never-echo', '--at', now(), '--view', 'candidates'],
    { env, cwd, timeout: 15000, encoding:'utf8' })
  assert(Number.isInteger(missing.status) && missing.status !== 0)
  const failedRead = missing.stderr.split('\n').find(line => line.startsWith('{"route"'))
  assert(failedRead && !failedRead.includes(home) && !failedRead.includes('private-sentinel'))
  const diagnostic = JSON.parse(failedRead)
  assert.equal(diagnostic.reason, 'recall_failed')
  assert.equal(diagnostic.previousReason, 'scope_mismatch')
  assert.equal(diagnostic.route, 'error')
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
  assert(advice.value.diagnostic.workerTiming.queueMs >= 0 && advice.value.diagnostic.timings.request >= 0)
  const quiet = call(['emx-advise','minutes'], {EMX_DIAGNOSTIC:'0'}, cli, 'Check contract two')
  assert.deepEqual(quiet.value,{response:advice.value.response})
  assert(!quiet.diagnostic)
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
  const measured = []
  const check = (response, route, lines, host = 'cli') => {
    const diag = response.diagnostic
    assert.equal(diag?.route, route, JSON.stringify(diag))
    const metrics = { host, route, deliveredCount: lines.length,
      deliveredBytes: Buffer.byteLength(lines.join('\n')), empty: !lines.length }
    assert.equal(diag.deliveredCount, metrics.deliveredCount)
    assert.equal(diag.deliveredBytes, metrics.deliveredBytes)
    assert.equal(diag.empty, metrics.empty)
    if (route !== 'native') assert.equal(diag.packedCount, metrics.deliveredCount)
    measured.push(metrics)
  }
  const probe = (q, extra = {}) => call(['recall', ...flags, '--at', now(), '--view', 'candidates', '--query', q], extra)
  const pinned = probe('LAB-INIT-1')
  assert(pinned.value.context.length >= 2)
  check(pinned, 'model', pinned.value.context)
  const offline = probe('LAB-INIT-1', { EMX_NATIVE_RECALL:'1' })
  check(offline, 'rules-pinned', offline.value.context)
  const native = probe('xyznomatch78240', { EMX_NATIVE_RECALL:'1' })
  check(native, 'native', native.value.context)
  for (const view of [[], ['--view', 'agent']]) {
    const r = call(['recall', ...flags, '--at', now(), ...view, '--query', 'LAB-INIT-1'])
    assert(!r.diagnostic.overBudget)
    check(r, 'native', r.value.context)
  }
  const preview = call(['recall', ...flags, '--at', now(), '--view', 'preview', '--query', 'LAB-INIT-1'])
  assert.equal(preview.diagnostic, null)
  if (policy === 'fusion') {
    const miss = probe('xyznomatch78240')
    assert(miss.diagnostic.indexedCount > 0 && miss.diagnostic.deliveredCount === 0)
    check(miss, 'model', [])
  }
  const history = '核对此前敲定的星际迁移阈值是多少？'
  if (policy === 'fusion') {
    for (const extra of [{}, { EMX_NATIVE_RECALL: '1' }, { EMX_DECISION_REMINDER: '0' }]) {
      const r = probe(history, extra)
      check(r, extra.EMX_NATIVE_RECALL ? 'native' : 'model', [])
      assert.deepEqual(r.value.context, [])
      const code = extra.EMX_DECISION_REMINDER ? undefined : 'DECISION_UNVERIFIED'
      assert.equal(r.value.decisionReminder?.code, code)
      assert.equal(r.diagnostic.reminder, code)
    }
    assert.equal(pinned.value.decisionReminder, undefined)
    assert.equal(native.value.decisionReminder, undefined)
  }
  for (const host of ['codex', 'antigravity', 'claude-code', 'kiro']) {
    for (const prompt of policy === 'fusion' ? ['LAB-INIT-1', history] : ['LAB-INIT-1']) {
      const request = { cwd, prompt, hook_event_name: 'UserPromptSubmit' }
      const vars = { ...env, EINZBERN_HOST: host }
      if (host === 'kiro') vars.USER_PROMPT = prompt
      if (host === 'claude-code') vars.CLAUDE_PROJECT_DIR = cwd
      if (host === 'antigravity') Object.assign(request, {
        lastUserInput: prompt, invocationNum: 0, hook_event_name: 'PreInvocation',
      })
      const r = spawnSync(process.execPath, [join(device, 'engine/hook.mjs'), 'user-prompt-submit'],
        { input: JSON.stringify(request), env: vars, cwd, timeout: 30000, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      const injected = host === 'kiro' ? r.stdout : host === 'antigravity'
        ? JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage
        : JSON.parse(r.stdout).hookSpecificOutput.additionalContext
      const diagnostic = JSON.parse(r.stderr.trim().split('\n').at(-1))
      if (prompt === history) {
        assert(injected.includes('本次未召回有效决定'))
        assert(!injected.includes(history))
        assert.equal(diagnostic.reminder, 'DECISION_UNVERIFIED')
        check({ diagnostic }, 'model', [], host)
      } else {
        for (const line of pinned.value.context) assert(injected.includes(line))
        assert(!injected.includes('本次未召回有效决定'))
        check({ diagnostic }, 'model', pinned.value.context, host)
      }
    }
  }
  const snapshots = () => {
    const db = new DatabaseSync(join(app, 'events.sqlite'), { readOnly: true })
    try {
      return db.prepare("SELECT payload FROM events WHERE kind='delivery' ORDER BY rowid").all()
        .map(row => JSON.parse(row.payload))
    } finally { db.close() }
  }
  const receipts = snapshots()
  assert.equal(receipts.length, measured.length)
  assert.equal(receipts[0].sourceTrace, pinned.diagnostic.trace)
  assert(!JSON.stringify(receipts).includes('LAB-INIT-1'))
  for (const [i, fields] of measured.entries()) {
    for (const [k, v] of Object.entries(fields)) assert.equal(receipts[i][k], v)
  }
  const review = call(['review', '--days', '1'], {}, join(rt, 'emx')).value
  assert.deepEqual(review.delivered, {
    requests: measured.length, empty: measured.filter(row => row.empty).length,
    entries: measured.reduce((n, row) => n + row.deliveredCount, 0),
    bytes: measured.reduce((n, row) => n + row.deliveredBytes, 0),
  })
  const event = { session:'synthetic',event_features:{host:'codex',turn_idx:1,turns_since_last_recall:1,
    prev_tool_error:false,error_streak:0,already_shown_count:1,has_recall_output:true,new_min_ids_in_output:1} }
  const shadow = call(['emx-event'],{},cli,JSON.stringify(event)).value.response
  assert(shadow.trace_id && shadow.action==='silent' && shadow.fallback===null)
  assert.equal(e('emx-telemetry','off').resident,false)
  assert.equal(e('emx-event').response.recorded,false)
  await stop()
  recall('rules-pinned')
  assert.deepEqual(snapshots(), receipts)
  console.log(JSON.stringify({version,policy,syntheticHandoff:Boolean(card),platform:process.platform,arch:process.arch,serviceReady:true,
    indexes:warm.indexes,read:'model',write:'model',successorAfterChange:true,offlinePins:true,
    concurrent:parallel.length,deliveryChecks:measured,shadowT:true,telemetry:false,linuxIsolation:process.platform==='linux' ? 'verified':'not-applicable'}))
} finally {
  await stop()
  scratch.remove()
}
