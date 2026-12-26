// SPDX-License-Identifier: Apache-2.0
// Disposable devices only. Measures a burst of independent CLI clients, including failures.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

process.umask(0o077)
const [archive, sha, models, repeats='2', installer, mode='W'] = process.argv.slice(2)
assert(['R', 'W'].includes(mode))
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
function invoke(args, input='', file=cli) {
  return new Promise(resolveCall => {
    const child=execFile(process.execPath,[file,...args],{env,cwd,timeout:120000,maxBuffer:2**22},
      (error,out,err) => {
        let body
        try { body=JSON.parse(out) } catch { /* a failed call stays in the denominator */ }
        const reason=err.match(/(?:Error: |"error":\s*")([a-z_]{3,60})/u)?.[1]
        const line=err.split('\n').find(s=>s.startsWith('{"route"'))
        const diagnostic=line ? JSON.parse(line) : body?.diagnostic
        resolveCall({body, diagnostic, status:error?.code??0, detail:error?(err||out).slice(-700):'', error:error ? reason ?? body?.reasonCode ?? 'exit_'+error.code : null})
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
try {
  mkdirSync(cwd)
  const installed=await checked(['--version',resolve(archive).split('/').at(-1).replace('.community.tar.gz',''),'--archive',resolve(archive),'--sha256',sha,'--model-archive',resolve(models)],
    installer ? resolve(installer) : resolve(import.meta.dirname,'../skill/mana-orchestrate/scripts/install.mjs'))
  const version=installed.current.version
  await checked(['init','--workspace',library,'--at',now(),'--project-name','Write lab','--project',cwd,'--cloud-hosted','false'])
  const getState=()=>checked(['rule-list','--project',cwd])
  const project=(await getState()).projectId
  const flags=['--workspace',library,'--project-id',project]
  await checked(['knowledge-init','--workspace',library,'--acknowledge-disposable','true'])
  const card=await checked(['knowledge-create',...flags,'--at',now(),'--scope','project',
    '--external-key','LAB-RETRY','--role-scopes','-','--category','workflow','--kind','fact',
    '--tags','transfer','--subject','Batch transfer retry schedule','--summary','Batch transfer retry schedule',
    '--snippet','Use exponential backoff','--accountable-owner-id','owner:test','--source-references','-',
    '--retrieval','default','--freshness','fresh','--last-verified','-','--stale-days','-','--export','metadata-only',
    '--body','Limit retries to three.'])
  assert(card.localCommitted && card.verifiedReadback)
  let revision=0, prior
  const decisions=[]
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
  async function burst(n, changing, round){
    const warm=await checked(['emx-warm','--wait'])
    const initial=await getState(), before=initial.headEventHash
    assert.equal(initial.projectId,project)
    assert(before && warm.indexReady && before===warm.head)
    const begin=performance.now()
    const calls=Array.from({length:n},async(_,i)=>{
      const isCard=(i+round)%2===0, kind=isCard?'card':'minutes'
      const relevant=isCard && (i+round)%4===0
      const draft=isCard ? relevant ? 'Batch transfer retry schedule' : 'Cumulonimbus clouds in a tropical cyclone' : 'Transport record audit'
      const start=performance.now()
      const {body,error,diagnostic:diag,status}=await invoke(['emx-advise',kind],draft)
      const end=performance.now()
      const resp=body?.response
      const valid=!error && diag?.slot==='W' && diag.route==='model' &&
        diag.policy===(isCard?'fusion':'lora') && diag.model===(isCard?'emx-1.0.0_frozen_e5_small_doc_encoder__fusion':'emx-1.0.0_W_prod_v1_dual_dora_C_kl__lora') &&
        typeof diag.trace==='string' && diag.trace.length>=8 && !seen.has(diag.trace) &&
        Number.isFinite(diag.inference_ms) && diag.inference_ms>=0 &&
        typeof diag.head==='string' && diag.head===resp?.headEventHash && Array.isArray(resp.suggestions) &&
        resp.suggestions.every(ref=>typeof ref==='string' && ref.length>0) && diag.count>=resp.suggestions.length
      if(valid)seen.add(diag.trace)
      return {kind,end,status,ms:Math.round(end-start),head:diag?.head,valid,reason:diag?.reason??error??(valid?'ok':'missing_evidence'),
        attempts:diag?.attempts??null,retryReasons:diag?.retries??[],cardCorrect:isCard?Boolean(valid&&(relevant?resp.suggestions.includes(card.id):resp.suggestions.length===0)):null}
    })
    const change=changing?sleep(80).then(mutate):null
    const [done,committed]=await Promise.all([Promise.all(calls),change])
    const state=await getState(), after=state.headEventHash
    assert(before && after && state.projectId===project)
    assert.equal(before!==after,changing)
    for(const {head,end,...record} of done){
      const unexpected=record.valid && head!==before && head!==after
      const overlappingPrior=record.valid && changing && head===before && end>=committed
      rows.push({...record,n,changing,round,unexpected,overlappingPrior,
        evidence:!record.valid?'unverified':changing?'changed':unexpected?'mismatch':'verified'})
    }
    if (changing) {
      // Only requests begun after the mutation was acknowledged must see its new head.
      const {body, error} = await invoke(['emx-advise','minutes'],'Transport record audit')
      assert(!error && body.diagnostic.route === 'model' && body.response.headEventHash === after &&
        body.diagnostic.head === after && body.response.suggestions.every(ref => ref.startsWith(prior + '#')))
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
  for(let round=0;round<Number(repeats);round++){
    for(const n of [1,4,8,16,24,32]){
      if(mode==='R'){
        for(const count of round%2?[2,1,0]:[0,1,2])await readBurst(n,count,round)
        continue
      }
      for(const changing of round%2?[true,false]:[false,true]) await burst(n,changing,round)
    }
  }
  const final=(await checked(['emx-warm','--wait'])).head
  assert.equal(final,(await getState()).headEventHash)
  assert(!existsSync(join(app,'events.sqlite')))
  console.log(JSON.stringify({version,sha,readbacks,rows}))
} finally {
  if(service && service.exitCode===null && !service.signalCode){
    const end=once(service,'exit')
    service.kill()
    await end
  }
  scratch.remove()
}
