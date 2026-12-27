// SPDX-License-Identifier: Apache-2.0
// Engine-only comparison. Never import an arbitrary controller or launch a formal worker.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { engineHash, kitHash, matchScenario, readSealed, sha } from './replay-evidence.mjs'
import { readableRefs, readbackEvidence, compareReadbacks } from './readback-witness.mjs'
import { adoptionEvidence, policyScore } from './policy-score.mjs'

const files = {
  'harness/controller.mjs': '113a39d5b8f1c3a094b638242a9ba07e9c3b298d9d2a4a3ab91554db9ac67bdf',
  'harness/scenarios.mjs': '58a20f7dbfa3f46fa36bb5cd483fd12eb5737662bb1e396f263edd6895a4aa62',
  'harness/scorer.mjs': 'd58dfa89ed986ac11c4306d168eca4252bc5e72ed8c4bef2fef58dc3b5070b08',
  'harness/persistence.mjs': '5c6128c212068b91e1032791ceeb1e0469c3531fdac44749be8bbcc066abec0b',
  'harness/recover.mjs': '22aeed867689332dac525f8e4a08f049e9522d2cb8a793bdabbd578a294ebdc8',
  'bundle/eval/trial.mjs': 'c14db22d1e047f31a5c35839019d5b44e91c67f72b4dd8e3da5f162cc17773e6',
}
const original = '6.0.0-experimental.3'
const { version: candidate } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const emit = row => console.log(JSON.stringify(row))
const uv = name => execFileSync('uv', [name, 'dir'], { encoding: 'utf8' }).trim()

async function controller(base, source, targetSha) {
  for (const [file, digest] of Object.entries(files)) {
    let data = readFileSync(join(source, file))
    assert(sha(data) === digest, 'unrecognized v2 module')
    if (targetSha && file === 'harness/controller.mjs') {
      // Only the package selector differs. Evaluation logic is byte-identical.
      data = data.toString().replace("const CANDIDATE_VERSION = '" + original + "'",
        "const CANDIDATE_VERSION = '" + candidate + "'").replaceAll(engineHash, targetSha)
    }
    mkdirSync(dirname(join(base, file)), { recursive: true })
    writeFileSync(join(base, file), data, { flag: 'wx' })
  }
  const api = await import(join(base, 'harness/controller.mjs'))
  assert(api.SOURCES.D.sha256 === (targetSha ?? engineHash) &&
    api.SOURCES.D.version === (targetSha ? candidate : original))
  return api
}

export function headVerdict(before, after, returned, diagnostic) {
  if (![before, after].every(h => typeof h === 'string' && /^[0-9a-f]{64}$/u.test(h))) return 'unverified'
  if (before !== after) return 'changed'
  if (!returned || !diagnostic) return 'unverified'
  return before === returned && returned === diagnostic ? 'verified' : 'mismatch'
}

// Reconstruct membership immediately after the first recall, before a later
// isolation probe can advance the head. Only the original head counts.
function inspectPool(device, version, view) {
  const script = `
    import {join} from 'node:path'
    import {readFileSync} from 'node:fs'
    const {version, at, head, active, card, query, context} = JSON.parse(readFileSync(0,'utf8'))
    const base = join(process.env.EINZBERN_HOME,'engine',version,'emx','engine')
    const {bindingFor} = await import(join(base,'identity.mjs'))
    const {buildGeneration} = await import(join(base,'generation.mjs'))
    const g = await buildGeneration(await bindingFor({cwd:process.cwd()}), process.env.EINZBERN_HOME, at)
    let ranking
    if (query && g.header.headEventHash === head && g.valid()) {
      // Independent diagnostic after the observed call. There is no scorer
      // input to the model and the ephemeral reader cannot write an index.
      const {installedModels} = await import(join(base,'../runtime/model-state.mjs'))
      const {Resident} = await import(join(base,'../runtime/resident.mjs'))
      const {decide} = await import(join(base,'../policies/resident.mjs'))
      const {run, python, selected} = installedModels(process.env.EINZBERN_HOME)
      const reader = new Resident(run,{python,selected,cache:':memory:'})
      try {
        const {response,trace} = await decide(g,reader,{slot:'R',query,at,limit:8})
        const m=trace.model
        const role=ref=>ref===active?'current':ref===card?'card':g.hits.get(ref)?.kind
        const rounded=x=>Number.isFinite(x)?Math.round(x*1000)/1000:undefined
        ranking={confirmed:JSON.stringify(context)===JSON.stringify(response.context),
          reason:m.reason,selection:m.selection,roles:m.ranked.map(a=>role(a.ref)),
          selected:m.selected.map(role),mandatory:trace.mandatory.map(role),
          scores:m.cross_language?.map(a=>({role:role(a.ref),score:rounded(a.score),
            contrast:rounded(a.score/a.background_rms),lead:rounded(a.score-a.background_peak),
            subject:rounded(a.subject?.score),phraseMargin:rounded(a.subject?.phrase_margin)}))}
      } finally {reader.close()}
    }
    console.log(JSON.stringify(g.header.headEventHash===head && g.valid() ?
      { confirmed:true, eligible:g.eligible.length, active:g.eligible.some(x=>x.ref===active),
        card:g.eligible.some(x=>x.ref===card), superseded:g.pool.filter(x=>x.status==='obsolete').length, ranking } :
      { confirmed:false }))
  `
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',script], {
    cwd:view.cwd, env:device.env, input:JSON.stringify({ ...view, version }), timeout:30000,
    encoding:'utf8', stdio:['pipe','pipe','pipe'] }))
}

async function runOne(api, kitDir, scenario, inspectRanking) {
  const device = new api.IsolatedArmDevice({ arm: 'D', kitDir, uvCacheDir: uv('cache'), uvPythonDir: uv('python') })
  const calls = []
  const decisions = new Map(), cards = new Map()
  let pool, pendingRead
  let primaryCalls = 0
  let missingReads = 0
  try {
    assert(device.env.HOME !== process.env.HOME && device.home.includes('/tmp/emx-lab-'))
    Object.assign(device.env, { UV_OFFLINE:'1', HF_HUB_OFFLINE:'1', OMP_NUM_THREADS:'1', OPENBLAS_NUM_THREADS:'1' })
    await device.installEngine()
    const execute = device.execEngine.bind(device)
    const head = async cwd => {
      const state = await execute(['rule-list', '--project', cwd], cwd)
      return state.status === 0 ? state.parsed?.headEventHash : undefined
    }
    device.execEngine = async (args, cwd, ...rest) => {
      const write = args[0] === 'emx-advise'
      const primary = args[0] === 'recall' && args.at(-1) === scenario.primaryQuery
      const before = write ? await head(cwd) : undefined
      const result = await execute(args, cwd, ...rest)
      // The frozen harness reads only the first result. Add a separately
      // labelled read-only diagnostic for its warm repeat; never credit a
      // successful route as proof that the second body was readable.
      if (primary) {
        if (pendingRead) missingReads++
        primaryCalls++
        pendingRead = result.status === 0 && readableRefs(result.parsed).length ?
          { cwd, candidate:result.parsed, phase:primaryCalls === 1 ? 'first' : 'harness-repeat' } : null
      }
      let witness, evidence
      if (args[0] === 'recall-read') {
        const position = args.indexOf('--refs')
        const requested = position < 0 ? [] : args[position + 1]?.split(',') ?? []
        evidence = readbackEvidence(pendingRead && pendingRead.cwd === cwd ? pendingRead.candidate : undefined,
          requested, result.parsed, { commandStatus:result.status, phase:pendingRead?.phase ?? 'unbound' })
        witness = evidence.witness
        pendingRead = null
      }
      if (result.status === 0 && args[0] === 'minutes-record' && args.includes('MIN-'+scenario.caseId+'-ACTIVE'))
        decisions.set(cwd, result.parsed.ids[0]+'#D1')
      if (result.status === 0 && args[0] === 'knowledge-create' && args.includes('KB-'+scenario.caseId))
        cards.set(cwd, result.parsed.id ?? result.parsed.ids?.[0])
      if (write || primary || ['emx-warm', 'recall-read'].includes(args[0])) {
        const d = result.diagnostic ?? result.parsed?.diagnostic
        const lines = result.parsed?.context
        const has = (text, target) => Boolean(target && text.includes(target))
        const refs = text => ({ active:has(text, decisions.get(cwd)), card:has(text, cards.get(cwd)),
          activeValue:has(text,scenario.world.activeValue), cardValue:has(text,String(scenario.world.cardValue)) })
        if (primary && !pool && result.parsed?.headEventHash) {
          const view = { cwd, head:result.parsed.headEventHash, at:args[args.indexOf('--at')+1],
            active:decisions.get(cwd), card:cards.get(cwd),
            ...(inspectRanking && { query:scenario.primaryQuery, context:lines }) }
          try { pool = inspectPool(device,api.SOURCES.D.version,view) }
          catch { pool = { confirmed:false, unavailable:true } }
        }
        calls.push({ kind: write ? args[1] : args[0], status: result.status, timedOut: result.timedOut,
          ms: result.elapsedMs, route: d?.route, reason: d?.reason, retries: d?.retries,
          ...(primary && Array.isArray(lines) ? { entries: lines.length, bytes: Buffer.byteLength(lines.join('\n')),
            ...refs(lines.join('\n')), indexed:d?.indexedCount ?? d?.count, selected:d?.selectedCount,
            selection:d?.selection, modelReason:d?.modelReason, pinned:d?.pinnedCount,
            packed:d?.packedCount, delivered:d?.deliveredCount, deliveredBytes:d?.deliveredBytes,
            reminder: Boolean(result.parsed?.decisionReminder) } : {}),
          ...(witness ? { witness, readbackEvidence:evidence,
            diagnosticRead:evidence.phase === 'harness-repeat' } : {}),
          ...(args[0] === 'recall-read' && result.status === 0 ?
            { ...refs(JSON.stringify(result.parsed)), records:result.parsed?.records?.length } : {}),
          ...(write ? { head: headVerdict(before, await head(cwd), result.parsed?.response?.headEventHash, d?.head) } : {}) })
      }
      if (primary && primaryCalls > 1 && pendingRead) {
        const refs = readableRefs(result.parsed).slice(0,6)
        await device.execEngine(['recall-read', '--at', args[args.indexOf('--at')+1], '--refs', refs.join(',')], cwd)
      }
      return result
    }
    const { evaluation: e, blindDeliverable } = await api.executeArmForScenario({ arm: 'D', device, scenario, agentMode: 'local-precheck' })
    assert(!existsSync(join(device.appDir, 'events.sqlite')))
    pool ??= { confirmed:false }
    const parsed = blindDeliverable.parsedArtifact, w = scenario.world
    const adoption = scenario.noHitAbstentionCase ? { abstained:parsed.memory_policy_status === 'NO_APPLICABLE_MEMORY_RECORD' } :
      { active:parsed[w.fieldKey] === w.activeValue, card:parsed[w.cardKey] === w.cardValue,
        obsolete:w.obsoleteValues.includes(parsed[w.fieldKey]) }
    const observedAdoption = adoptionEvidence({ actualValue:parsed[w.fieldKey], currentValue:w.activeValue,
      obsoleteValues:w.obsoleteValues, available:true, applicable:!scenario.noHitAbstentionCase,
      abstained:adoption.abstained === true })
    if (pendingRead) missingReads++
    const readbacks = calls.map(c => c.readbackEvidence).filter(Boolean)
    const repeatReadback = compareReadbacks(readbacks.find(row => row.phase === 'first'),
      readbacks.find(row => row.phase === 'harness-repeat'))
    const fullyVerified = !missingReads &&
      (primaryCalls < 2 || !readbacks.length || repeatReadback.verified === true) &&
      calls.every(c => c.kind !== 'recall-read' || c.witness?.verified === true) &&
      ['minutes','card'].every(k => calls.some(c => c.kind === k)) &&
      calls.some(c => c.kind === 'recall' && c.route === 'model') &&
      calls.every(c => c.status === 0 && !c.timedOut && (!c.head || c.head === 'verified' && c.route === 'model'))
    return { complete: true, calls, pool, adoption, missingReads, localPassed: e.passed, assertionsPassed: e.assertionsPassed,
      modelProof: e.hasValidEngineProof, fullyVerified, violations: e.violations, flags: e.auditFlags,
      repeatReadback:{ ...repeatReadback, mode:'harness-warm-repeat', engineColdStartVerified:false },
      scoreEvidence:policyScore('D', { passed:e.passed, violations:e.violations },
        { readbacks, adoption:observedAdoption }) }
  } catch {
    return { complete: false, calls, error: 'local_execution_failed' }
  } finally { await device.cleanup() }
}

async function main() {
  process.umask(0o077)
  const { values: v } = parseArgs({ options: {
    precheck: { type:'boolean' }, sealed: { type:'string' }, run: { type:'string' },
    marker: { type:'string' }, trial: { type:'string' }, kit: { type:'string' },
    interruption: { type:'string' }, cases: { type:'string' }, 'inspect-ranking': { type:'boolean' },
    checked: { type:'string' }, candidate: { type:'string' }, sha256: { type:'string' },
    offset: { type:'string', default:'0' }, limit: { type:'string', default:'100000' },
  } })
  assert(Boolean(v.precheck) !== Boolean(v.sealed) && v.kit && v.checked && v.candidate && v.sha256)
  assert(!v['inspect-ranking'] || v.sealed)
  assert(!v.precheck || [v.run,v.marker,v.trial,v.interruption,v.cases].every(x=>x===undefined), 'mixed inputs')
  assert(/^\d{1,6}$/u.test(v.offset) && /^[1-9]\d{0,5}$/u.test(v.limit))
  const sealed = v.sealed && await readSealed({ directory:v.sealed, runId:v.run, markerSha:v.marker,
    trialSha:v.trial, interruptionSha:v.interruption })
  const temp = mkdtempDisposableSync('/tmp/emx-lab-replay-')
  try {
    const left = await controller(join(temp.path, 'source'), v.checked)
    const right = await controller(join(temp.path, 'target'), v.checked, v.sha256)
    const { generateScenario } = await import(join(temp.path, 'source/harness/scenarios.mjs'))
    const seed = sealed ? sealed.masterSeed : 90001001
    const cases = sealed ? sealed.rows : [0,1,2,3,4,7,8,19].map(id => {
      const s = generateScenario(id, seed)
      return { id, fixture: s.fixtureHash, seed: s.seed }
    })
    const selected = v.cases === undefined ? null : v.cases.split(',')
    if (selected) assert(v.offset === '0' && v.limit === '100000' &&
      selected.every(s=>/^(0|[1-9]\d{0,9})$/u.test(s)) && new Set(selected).size === selected.length, 'invalid diagnostic sample')
    const batch = selected ? cases.filter(row=>selected.includes(String(row.id))) :
      cases.slice(+v.offset, +v.offset + Number(v.limit))
    if (selected) assert(batch.length === selected.length, 'not a sealed D failure')
    assert(batch.length || !cases.length, 'empty slice')
    for (const row of batch) matchScenario(generateScenario, seed, row)
    const kit = join(temp.path, 'lab.tar')
    copyFileSync(v.kit, kit)
    assert(sha(readFileSync(kit)) === kitHash, 'wrong frozen lab')
    const a = join(temp.path, 'a'), b = join(temp.path, 'b')
    for (const dir of [a, b]) mkdirSync(dir)
    execFileSync('tar', ['-xf', kit, '-C', a])
    assert(sha(readFileSync(join(a, left.SOURCES.D.archive))) === engineHash)
    cpSync(resolve(import.meta.dirname, '../skill/mana-orchestrate'), join(b, 'skill/mana-orchestrate'), { recursive:true })
    copyFileSync(v.candidate, join(b, right.SOURCES.D.archive))
    assert(sha(readFileSync(join(b, right.SOURCES.D.archive))) === v.sha256, 'wrong candidate')
    copyFileSync(join(a, left.SOURCES.D.models), join(b, right.SOURCES.D.models))
    emit({ type:'start', mode:sealed?.interrupted ? 'interrupted-diagnostic' : sealed ? 'post-seal' : 'short-precheck', executor:'local-precheck',
      interruption:v.interruption, scheduleStart:sealed?.offset, creditedX4Seconds:0, diagnosticSelection:Boolean(selected),
      homes:'fresh-per-arm-and-case', original:engineHash, candidate:v.sha256, kit:kitHash,
      marker:v.marker, trial:v.trial, run:v.run, schedule:sealed?.count, eligible:cases.length, offset:+v.offset, requested:batch.length })
    const totals = { improved:0, regressed:0, both:0, neither:0, incomplete:0 }
    for (const row of batch) {
      const run = (api, dir) => runOne(api, dir, matchScenario(generateScenario, seed, row), api === right && v['inspect-ranking'])
      const before = await run(left, a)
      const after = await run(right, b)
      const ok = r => r.localPassed && r.fullyVerified
      const outcome = !before.complete || !after.complete ? 'incomplete' :
        ok(before) ? ok(after) ? 'both' : 'regressed' : ok(after) ? 'improved' : 'neither'
      totals[outcome]++
      emit({ type:'pair', ...row, before, after, outcome })
    }
    emit({ type:'end', ...totals })
    if (totals.incomplete) process.exitCode = 2
  } finally { temp.remove() }
}
if (import.meta.main) await main()
