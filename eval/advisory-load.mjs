// SPDX-License-Identifier: Apache-2.0
// Disposable devices only. Measures a burst of independent CLI clients, including failures.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { adviceScope, assessInterval, auditSuggestion, boundHead, observeHead, summarizeAudits, summarizeIntervals } from './advisory-heads.mjs'

import { recheckWait } from './advisory-wait.mjs'

const scopeObserver = new URL('./advisory-scope.mjs', import.meta.url)
const scopeObserverSha256 = createHash('sha256').update(readFileSync(scopeObserver)).digest('hex')

process.umask(0o077)
const [archive, sha, models, repeats='2', installer, mode='W'] = process.argv.slice(2)
assert(['R', 'W'].includes(mode))
const levels=(process.env.EMX_LOAD_LEVELS || '1,4,8,16,24,32').split(',').map(Number)
assert(levels.length && levels.every(n=>Number.isSafeInteger(n) && n>=1 && n<=64))
assert(new Set(levels).size===levels.length)
assert(['short','unique'].includes(process.env.EMX_LOAD_DRAFTS??'short'))
const varied=process.env.EMX_LOAD_DRAFTS==='unique'
const bank=Number(process.env.EMX_LOAD_BANK??0)
assert(Number.isSafeInteger(bank) && bank>=0 && bank<=8192)
const cold=process.env.EMX_LOAD_COLD==='1'
const recheck=process.env.EMX_LOAD_RECHECK==='1'
const headMode=process.env.EMX_LOAD_HEADS ?? 'burst'
assert(headMode==='burst' || headMode==='draft' && mode==='W' && recheck)
const preset=process.env.EMX_LOAD_SEALED_X3
const manifestHash=process.env.EMX_LOAD_MANIFEST_SHA
assert(preset===undefined ? manifestHash===undefined :
  mode==='W' && preset && /^[a-f0-9]{64}$/u.test(manifestHash))
const writes=Number(process.env.EMX_LOAD_WRITES??1)
assert(Number.isSafeInteger(writes) && writes>=1 && writes<=12)
const delayMs=Number(process.env.EMX_LOAD_WRITE_DELAY??80)
assert(Number.isSafeInteger(delayMs) && delayMs>=0 && delayMs<=2000)
const arm=process.argv[8]
if(arm) assert(mode==='W' && ['A','B'].includes(arm) && process.send)
async function barrier(step) {
  if(!arm) return
  const {promise,resolve,reject}=Promise.withResolvers()
  const stopped=()=>reject(Error('pair disconnected'))
  const resume=message=>resolve(message)
  try {
    process.once('disconnect',stopped)
    process.once('message',resume)
    process.send({step})
    const answer=await promise
    assert.equal(answer.step,step)
    return answer
  } finally {
    process.off('disconnect',stopped)
    process.off('message',resume)
  }
}
const selectedKind=process.env.EMX_LOAD_KIND||'mixed'
assert(['mixed','card','minutes'].includes(selectedKind))
assert(archive && /^[a-f0-9]{64}$/.test(sha) && models && /^[1-9]\d?$/.test(repeats))
const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
const home = realpathSync(scratch.path)
const cwd = join(home,'project')
const device = join(home,'.einzbern')
const app = join(home,'.local/share/emx')
const cli = join(device,'engine/einzbern.mjs')
const library = join(home,'library')
const uv = field => execFileSync('uv',[field,'dir'],{encoding:'utf8'}).trim()
const env = { PATH:process.env.PATH, HOME:home, TMPDIR:home, EMX_LAB_HOME:home, EINZBERN_HOME:device,
  EMX_DIAGNOSTIC:'1', UV_OFFLINE:'1', UV_CACHE_DIR:uv('cache'), UV_PYTHON_INSTALL_DIR:uv('python') }
const now = () => new Date().toISOString()
let expectedIdentitySha256
function invoke(args, input='', file=cli) {
  return new Promise(resolveCall => {
    const nonce=args[0]==='emx-advise' ? randomUUID() : undefined
    const nodeArgs=[...(nonce ? ['--import',scopeObserver.href] : []),file,...args]
    const commandEnv=nonce ? {...env,EMX_EVAL_SCOPE_NONCE:nonce} : env
    const child=execFile(process.execPath,nodeArgs,{env:commandEnv,cwd,timeout:120000,maxBuffer:2**22},
      (error,out,err) => {
        let body, denied
        if (error && args[0]==='minutes-record') {
          try { denied=JSON.parse(err||out) } catch { /* fail setup below */ }
        }
        try { body=JSON.parse(out) } catch { /* a failed call stays in the denominator */ }
        const reason=err.match(/(?:Error: |"error":\s*")([a-z_]{3,60})/u)?.[1]
        const line=err.split('\n').find(s=>s.startsWith('{"route"'))
        let diagnostic=body?.diagnostic
        if(line) try { diagnostic=JSON.parse(line) } catch { /* keep the failed command in its denominator */ }
        const events=[]
        let malformed=false
        if(nonce) for(const line of err.split('\n').filter(s=>s.startsWith('{"emxEvalScope":')))
          try { events.push(JSON.parse(line)) } catch { malformed=true }
        const scopeWitness=nonce ? {nonce,pid:child.pid,observerSha256:scopeObserverSha256,expectedIdentitySha256,events,malformed,
          invocation:{argv:[process.execPath,...nodeArgs],cwd,environment:commandEnv}} : undefined
        resolveCall({body, denied, diagnostic, scopeWitness,status:error?.code??0, detail:error?(err||out).slice(-700):'', error:error ? reason ?? body?.reasonCode ?? 'exit_'+error.code : null})
      })
    child.stdin.on('error',()=>{})
    child.stdin.end(input)
  })
}
async function checked(args, file) {
  const r=await invoke(args,'',file)
  assert(r.body && !r.error, args[0]+': '+r.error+' '+r.detail)
  return r.body
}
let service
let fixture
try {
  mkdirSync(cwd)
  const installed=await checked(['--version',resolve(archive).split('/').at(-1).replace('.community.tar.gz',''),'--archive',resolve(archive),'--sha256',sha,'--model-archive',resolve(models)],
    installer ? resolve(installer) : resolve(import.meta.dirname,'../skill/mana-orchestrate/scripts/install.mjs'))
  const version=installed.current.version
  assert(installed.ok && installed.archiveSha256===sha &&
    resolve(archive).endsWith('/'+version+'.community.tar.gz'))
  expectedIdentitySha256=createHash('sha256').update(readFileSync(
    join(device,'engine',version,'emx/engine/identity.mjs'))).digest('hex')
  let scope
  if(preset){
    // Only the synthetic, sealed copy is an input. No registry, identity, engine
    // or path from the supplied workspace is reused by the disposable device.
    const source=realpathSync(preset)
    const receipt=JSON.parse(readFileSync(join(source,'verified.json')))
    const raw=readFileSync(join(source,'manifest.json'))
    assert(receipt.fixture==='sealed-x3-synthetic' && receipt.verified===true &&
      receipt.digest===manifestHash && createHash('sha256').update(raw).digest('hex')===manifestHash)
    const manifest=JSON.parse(raw)
    assert(manifest.workspaceId===receipt.workspaceId && manifest.headEventHash===receipt.head &&
      manifest.version===receipt.version && manifest.files.length===receipt.files)
    const {materializeCopy}=await import(join(device,'engine',version,'emx/engine/recovery.mjs'))
    materializeCopy(join(source,'Ether'),library,manifest)
    const copy=join(home,'manifest.json')
    writeFileSync(copy,raw,{flag:'wx'})
    const checkedCopy=await checked(['snapshot-verify','--root',library,'--manifest',copy])
    assert(checkedCopy.reasonCode==='SNAPSHOT_VERIFIED' && checkedCopy.files===receipt.files)
    fixture={sha256:manifestHash,version:receipt.version,files:receipt.files}
    const identity=join(device,'engine',version,'emx/.baselines/einzbern/dist/build/packages/core/src/device-identity.js')
    const {readOrCreateDevice}=await import(identity)
    const {device:writer}=await readOrCreateDevice({home:device,hostname:'synthetic-reader'})
    // Enroll a fresh, disposable writer only on the verified scratch copy.
    env.EINZBERN_LIBRARY_WRITER=JSON.stringify({root:library,home:device,deviceId:writer.deviceId,
      libraryId:manifest.workspaceId,enroll:true})
    const created=await checked(['project-create','--workspace',library,'--at',now(),'--external-key','PRJ-SYN-W-LOAD',
      '--name','Write lab','--actor','owner:test'])
    delete env.EINZBERN_LIBRARY_WRITER
    const id=created.id??created.projectId??created.ids?.[0]
    assert(id)
    scope={ workspaceId:manifest.workspaceId, projectId:id }
    await checked(['library-register','--project',cwd,'--project-id',id,'--library',library,'--cloud-hosted','false','--at',now()])
  }else{
    await checked(['init','--workspace',library,'--at',now(),'--project-name','Write lab','--project',cwd,'--cloud-hosted','false'])
  }
  const getState=async()=>{
    const state=await checked(['rule-list','--project',cwd])
    scope??=Object.freeze({workspaceId:state.workspaceId,projectId:state.projectId})
    const {error}=boundHead(state,scope)
    assert(!error,'readback '+error)
    return state
  }
  const project=(await getState()).projectId
  const independent=()=>observeHead(()=>invoke(['rule-list','--project',cwd]),scope)
  const flags=['--workspace',library,'--project-id',project]
  if(!preset)await checked(['knowledge-init','--workspace',library,'--acknowledge-disposable','true'])
  const card=await checked(['knowledge-create',...flags,'--at',now(),'--scope','project',
    '--external-key','LAB-RETRY','--role-scopes','-','--category','workflow','--kind','fact',
    '--tags','transfer','--subject','Batch transfer retry schedule','--summary','Batch transfer retry schedule',
    '--snippet','Use exponential backoff','--accountable-owner-id','owner:test','--source-references','-',
    '--retrieval','default','--freshness','fresh','--last-verified','-','--stale-days','-','--export','metadata-only',
    '--body','Limit retries to three.'])
  assert(card.localCommitted && card.verifiedReadback)
  let revision=0, prior
  const decisions=[], background=new Set()
  if(bank) {
    const file=join(home,'synthetic-decisions.json')
    for(let offset=0;offset<bank;offset+=2048){
      const texts=Array.from({length:Math.min(bank-offset,2048)},(_,i)=>
        'Station '+(i+offset)+' samples regional rainfall using rain gauge '+(17*(i+offset)+13)+'.')
      writeFileSync(file,JSON.stringify(texts))
      const args=['minutes-record',...flags,'--at',now(),'--actor','agent:lab',
        '--external-key','SYN-MET-'+offset,'--title','Weather stations '+offset,'--summary','Regional observations',
        '--decisions-file',file]
      const attempt=await invoke(args)
      let row=attempt.body
      if(attempt.error) {
        // Only independent, disjoint synthetic weather stations coexist.
        const denial=attempt.denied
        assert(denial, attempt.detail)
        assert.equal(denial.reasonCode,'MINUTES_POSSIBLE_CONFLICT')
        assert(denial.conflicts.length && denial.conflicts.every(ref=>background.has(ref)))
        row=await checked([...args,'--coexists',denial.conflicts.join(',')])
      }
      assert(row.localCommitted && row.verifiedReadback)
      texts.forEach((_,i)=>background.add(row.ids[0]+'#D'+(i+1)))
    }
  }
  async function mutate(){
    const n=++revision
    const row=await checked(['minutes-record',...flags,'--at',now(),'--actor','agent:lab',
      '--external-key','LOAD-MIN-'+n,'--title','Transport record '+n,'--summary','Delivery audit '+n,
      '--decisions','Record the transfer number '+n,...(prior?['--supersedes',prior+'#D1=D1']:[])])
    assert(row.localCommitted && row.verifiedReadback)
    prior=row.ids[0]
    decisions.push(prior+'#D1')
    return performance.now()
  }
  await mutate()
  const work=mode==='R' && (await checked(['work-create',...flags,'--at',now(),'--actor','agent:lab',
    '--kind','Initiative','--external-key','LOAD-INIT-1','--title','Resolve active decision','--decided-in',prior])).ids[0]
  if(work)await mutate()
  service=spawn(process.execPath,[join(device,'engine',version,'emx/hosts/memory.mjs')],{env,cwd:app,stdio:['ignore','ignore','inherit']})
  for(let i=0;i<200;i++){
    await sleep(100)
    assert.equal(service.exitCode,null)
    if(existsSync(join(app,'memory.sock')) && (await checked(['emx-status'])).response.serviceReady) break
  }
  const status=(await checked(['emx-status'])).response
  assert(status.serviceReady && status.enabled && !status.telemetry)
  const seen=new Set()
  const rows=[]
  let readbacks = 0
  const checks=[]
  function supported(body,diag,isCard,observedScope) {
    const resp=body?.response
    const ok=Boolean(diag?.slot==='W' && diag.route==='model' &&
      diag.policy===(isCard?'fusion':'lora') && diag.model===(isCard?'emx-1.0.0_frozen_e5_small_doc_encoder__fusion':'emx-1.0.0_W_prod_v1_dual_dora_C_kl__lora') &&
      typeof diag.trace==='string' && diag.trace.length>=8 && !seen.has(diag.trace) &&
      Number.isFinite(diag.inference_ms) && diag.inference_ms>=0 && diag.head &&
      typeof diag.head==='string' && diag.head===resp?.headEventHash && resp.governanceReview?.targetProjectId===project &&
      observedScope && !observedScope.error &&
      !resp.fallback && Array.isArray(resp.suggestions) && resp.suggestions.length<=3 &&
      resp.suggestions.every(ref=>typeof ref==='string' && ref.length>0) &&
      new Set(resp.suggestions).size===resp.suggestions.length && Number.isInteger(diag.count) &&
      diag.count===(isCard ? 1 : background.size+1))
    if(ok)seen.add(diag.trace)
    return ok
  }
  async function burst(n, changing, round){
    const warm=await checked(['emx-warm','--wait'])
    if(cold) await mutate()
    const proofStart=performance.now()
    const initial=await getState(), before=initial.headEventHash, original=prior+'#D1'
    assert.equal(initial.projectId,project)
    assert(before && warm.indexReady && (cold ? before!==warm.head : before===warm.head))
    const begin=performance.now()
    const advise=async i=>{
      const isCard=selectedKind==='mixed'?(i+round)%2===0:selectedKind==='card', kind=isCard?'card':'minutes'
      const relevant=isCard && (i+round)%4===0
      const draft=isCard ? relevant ? 'Batch transfer retry schedule' : 'Cumulonimbus clouds in a tropical cyclone' : 'Transport record audit'
      const suffix=varied?' '+(i%2?'合成审阅批次':'synthetic sample')+' '+[round,n,Number(changing),i].join('-'):''
      const entered=performance.now()
      const priorRead=headMode==='draft' ? await independent() : undefined
      const start=performance.now()
      const {body,error,diagnostic:diag,status,scopeWitness}=await invoke(['emx-advise',kind],draft+suffix)
      const end=performance.now()
      const afterRead=headMode==='draft' ? await independent() : undefined
      const finished=performance.now()
      const resp=body?.response
      const observedScope=adviceScope(body,scopeWitness,scope)
      const valid=!error && supported(body,diag,isCard,observedScope)
      return {kind,end,status,scope:{...scope},
        bindingChanged:observedScope.error==='scope',scopeObservationError:observedScope.error??null,
        responseBinding:observedScope.responseBinding,observedBinding:observedScope.observedBinding,
        scopeProof:observedScope.proof,scopeWitness,
        wireResponse:resp??null,wireDiagnostic:diag ? {slot:diag.slot,route:diag.route,trace:diag.trace,
          policy:diag.policy,model:diag.model,count:diag.count,head:diag.head,inference_ms:diag.inference_ms} : null,
        refs:Array.isArray(resp?.suggestions)?resp.suggestions:[],pool:diag?.count,ms:Math.round(end-start),head:diag?.head,valid,
        reason:diag?.reason??error??(observedScope.error?'scope_'+observedScope.error:valid?'ok':'missing_evidence'),
        ...(priorRead && { interval:{ before:priorRead, after:afterRead, entered, finished, totalMs:Math.round(finished-entered) } }),
        clientMs:diag?.elapsedMs,serviceMs:diag?.service_ms,inferenceMs:diag?.inference_ms,
        profile:diag?.timings,worker:diag?.workerTiming,retryDetails:diag?.retryDetails,
        attempts:diag?.attempts??null,retryReasons:diag?.retries??[],cardCorrect:isCard&&valid?Boolean(relevant?resp.suggestions.includes(card.id):resp.suggestions.length===0):null}
    }
    const calls=Array.from({length:n},(_,i)=>advise(i))
    const visible=new Map([[before, original]])
    const change=changing?(async()=>{
      await sleep(delayMs)
      let committed
      for(let i=0;i<writes;i++){
        committed=await mutate()
        if(i+1<writes)visible.set((await getState()).headEventHash,prior+'#D1')
      }
      return committed
    })():null
    const [done,committed]=await Promise.all([Promise.all(calls),change])
    const endBurst=performance.now()
    const state=await getState(), after=state.headEventHash
    const endProof=performance.now()
    assert(before && after && state.projectId===project)
    assert.equal(before!==after,changing)
    visible.set(after,prior+'#D1')
    assert.equal(visible.size,changing?writes+1:1)
    const observedMs=Math.round(performance.now()-proofStart)
    // One independent recheck of the *same draft* across a stable interval.
    // Do not change the original result, replace an invalid reply, or repeat a mutation.
    const repeat=changing && recheck ? await Promise.all(done.map((r,i)=>
      r.valid && visible.has(r.head) ? advise(i) : null)) : null
    const endRetry=performance.now()
    const stable=repeat ? await getState() : state
    const readsMs={before:Math.round(begin-proofStart),after:Math.round(endProof-endBurst),
      afterRetry:repeat?Math.round(performance.now()-endRetry):0}
    const totalMs=Math.round(performance.now()-proofStart)
    let index=0
    for(const item of done){
      const {head,end,refs,interval,...record}=item
      const unexpected=record.valid && !visible.has(head)
      const overlappingPrior=record.valid && changing && head!==after && end>=committed
      const validRefs=record.valid && refs.every(ref=>record.kind==='card' ? ref===card.id :
        background.has(ref) || ref===visible.get(head))
      const draftIndex=index++
      const next=repeat?.[draftIndex]
      const checked=next && {
        ms:next.ms,status:next.status,reason:next.reason,attempts:next.attempts,cardCorrect:next.cardCorrect,
        clientMs:next.clientMs,serviceMs:next.serviceMs,inferenceMs:next.inferenceMs,
        profile:next.profile,worker:next.worker,retryDetails:next.retryDetails,
        scopeProof:next.scopeProof,scopeWitness:next.scopeWitness,responseBinding:next.responseBinding,
        observedBinding:next.observedBinding,wireResponse:next.wireResponse,wireDiagnostic:next.wireDiagnostic,
        evidence:!next.valid?'unverified':stable.projectId!==project?'mismatch':
          stable.headEventHash!==after?'changed':next.head!==after ||
          !next.refs.every(ref=>record.kind==='card'?ref===card.id:background.has(ref)||ref===prior+'#D1') ?
            'mismatch':'verified',
      }
      if(interval){
        const first=assessInterval(item,visible,validRefs)
        const again=next ? assessInterval(next,visible,checked.evidence==='verified') : undefined
        record.interval={first,repeat:again,elapsedMs:Math.round((next?.interval.finished??interval.finished)-interval.entered)}
        if(next) record.interval.wait=recheckWait(interval.finished,done.map(r=>r.interval.finished),
          committed,endBurst,endProof,next.interval.entered)
        const audit = (call, measurement, contentCorrect) => ({ ...measurement,
          status:call.status, reason:call.reason, attempts:call.attempts,
          retryDetails:call.retryDetails ?? [], contentCorrect })
        record.audit=auditSuggestion({id:[round,n,Number(changing),draftIndex].join('/'),kind:record.kind,
          attempts:[audit(record,first,record.cardCorrect ?? validRefs),
            ...(next ? [audit(next,again,next.cardCorrect ?? checked.evidence==='verified')] : [])]})
      }
      rows.push({...record,n,changing,round,unexpected,overlappingPrior,validRefs,observedMs,totalMs,readsMs,checked,
        evidence:!record.valid?'unverified':unexpected||!validRefs?'mismatch':changing?'changed':'verified'})
    }
    if (changing) {
      // Only requests begun after the mutation was acknowledged must see its new head.
      for(const kind of ['minutes','card']){
        const cardCheck=kind==='card'
        const {body,error,diagnostic:diag,scopeWitness}=await invoke(['emx-advise',kind],
          cardCheck?'Batch transfer retry schedule':'Transport record audit')
        const observedScope=adviceScope(body,scopeWitness,scope)
        const valid=!error && supported(body,diag,cardCheck,observedScope) && diag.head===after &&
          (cardCheck ? body.response.suggestions.length===1 && body.response.suggestions[0]===card.id :
            body.response.suggestions.every(ref=>background.has(ref) || ref===prior+'#D1'))
        checks.push({n,round,kind,valid,scopeWitness,wireResponse:body?.response??null,
          responseBinding:observedScope.responseBinding,observedBinding:observedScope.observedBinding,
          reason:valid?'ok':diag?.reason??error??(observedScope.error?'scope_'+observedScope.error:'invalid_readback')})
      }
      const proof=await getState()
      assert(proof.projectId===project && proof.headEventHash===after)
      readbacks++
    }
    console.error(version,round,n,changing,done.filter(r=>r.valid).length,Math.round(performance.now()-begin))
  }
  const recall=()=>invoke(['recall',...flags,'--at',now(),'--view','candidates','--query','LOAD-INIT-1'])
  async function readBurst(n, changes, round){
    const heads=new Map()
    const capture=async()=>heads.set((await getState()).headEventHash,prior+'#D1')
    const warm=await checked(['emx-warm','--wait'])
    await capture()
    assert(warm.indexReady && heads.has(warm.head))
    const begin=performance.now()
    const write=async()=>{
      for(let i=0;i<changes;i++){
        if(!i)await sleep([45,85,0][round%3])
        await mutate()
        await capture()
      }
    }
    const updates=write()
    const done=await Promise.all(Array.from({length:n},async(_,i)=>{
      const kind=(round+i)%3===1?'warm':'R'
      const start=performance.now()
      const call=kind==='R'?await recall():await invoke(['emx-warm','--wait'])
      return {kind,call,ms:Math.round(performance.now()-start)}
    }))
    await updates
    assert.equal(heads.size,changes+1)
    const current=[...heads.keys()].at(-1)
    const validRead=body=>{
      const context=body?.context?.join('\n')??''
      const correct=heads.get(body?.headEventHash)
      return Boolean(correct && context.includes(work) && context.includes(correct) &&
        !decisions.some(id=>id!==correct && context.includes(id)) &&
        body.governanceReview?.targetProjectId===project && Buffer.byteLength(context)<=body.perPromptBytes)
    }
    for(const {kind,call:{body,error,diagnostic:diag,status},ms} of done){
      const observed=heads.has(kind==='warm'?body?.head:body?.headEventHash)
      const correct=kind==='R'?validRead(body):null
      const valid=!error && (kind==='warm' ? Boolean(body?.indexReady && observed) :
        correct && diag?.deliveredCount===body.context.length &&
        (diag?.route==='native' || diag?.head===body.headEventHash))
      rows.push({n,changes,round,kind,ms,valid,status,observed,correct,lines:body?.context?.length??null,route:diag?.route??(error?'error':'ready'),
        reason:diag?.reason??error??(valid?'ok':'missing_evidence'),
        attempts:diag?.attempts??null,retryReasons:diag?.retries??[]})
    }
    const check=await recall()
    assert(!check.error && validRead(check.body) && check.body.headEventHash===current)
    readbacks++
    console.error(version,round,n,changes,rows.slice(-n).filter(r=>r.valid).length,Math.round(performance.now()-begin))
  }
  let step=0
  for(let round=0;round<Number(repeats);round++){
    for(const n of levels){
      if(mode==='R'){
        for(const count of round%2?[2,1,0]:[0,1,2])await readBurst(n,count,round)
        continue
      }
      for(const changing of round%2?[true,false]:[false,true]){
        const turn=await barrier(step++)
        await burst(n,changing,round)
        if(arm) for(const row of rows.slice(-n))Object.assign(row,{arm,...turn})
      }
    }
  }
  await barrier(step)
  const final=(await checked(['emx-warm','--wait'])).head
  assert.equal(final,(await getState()).headEventHash)
  assert(!existsSync(join(app,'events.sqlite')))
  const intervals=summarizeIntervals(rows)
  const audits=rows.some(r=>r.audit) ? summarizeAudits(rows.map(r=>r.audit)) : undefined
  console.log(JSON.stringify({version,sha,fixture,readbacks,checks,levels,varied,bank,cold,recheck,delayMs,writes,selectedKind,headMode,
    scopeObserver:{schemaVersion:'emx.eval.advisory-scope.v1',sha256:scopeObserverSha256,identitySha256:expectedIdentitySha256,
      latencyBoundary:'CLI timings include --import observation on both arms. Measured observer work is incomplete; do not subtract it or claim unobserved package latency.'},
    intervals,audits,rows}))
  if(!arm && intervals?.failed) process.exitCode=2
  // The paired parent must receive both full denominators before setting its exit status.
  if(!arm && (checks.some(c=>!c.valid) ||
      rows.some(r=>!r.valid || r.unexpected || r.validRefs===false || r.cardCorrect===false ||
        (mode==='W' && recheck && r.changing && (r.checked?.evidence!=='verified' || r.checked.cardCorrect===false)))))process.exitCode=2
} finally {
  if(service && service.exitCode===null && !service.signalCode){
    const end=once(service,'exit')
    service.kill()
    await end
  }
  scratch.remove()
  if(arm && process.connected) process.disconnect()
}
