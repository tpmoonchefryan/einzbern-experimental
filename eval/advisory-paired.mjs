// SPDX-License-Identifier: Apache-2.0
// Two disposable devices. Interleave whole bursts, never competing for the
// machine in the timed window. Neither readiness nor T is in the denominator.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { on, once } from 'node:events'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pairedTiming } from './advisory-timing.mjs'
import { summarizeIntervals } from './advisory-heads.mjs'

process.umask(0o077)
const [oldFile, oldSha, newFile, newSha, model, dest, count='8', oldInstaller='', newInstaller=''] = process.argv.slice(2)
const repeats=Number(count)
const levels=(process.env.EMX_LOAD_LEVELS??'24,32').split(',').map(Number)
assert(oldFile && newFile && model && dest && /^\d+$/.test(count) && repeats>=2 && repeats<=98 && repeats%2===0)
assert(levels.length && levels.every(n=>Number.isSafeInteger(n) && n>=1 && n<=64) && new Set(levels).size===levels.length)
assert([oldSha,newSha].every(x=>/^[a-f0-9]{64}$/u.test(x)))
mkdirSync(dest)
const write=(name,data)=>writeFileSync(join(dest,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'})
const workers=[]
function start(file,sha,arm) {
  const output=openSync(join(dest,arm+'.json'),'wx')
  const log=openSync(join(dest,arm+'.log'),'wx')
  try {
    const child=fork(join(import.meta.dirname,'advisory-load.mjs'),
      [resolve(file),sha,resolve(model),String(repeats),arm==='A'?oldInstaller:newInstaller,'W',arm],
      {stdio:['ignore',output,log,'ipc'],env:{...process.env,EMX_LOAD_LEVELS:levels.join(',')}})
    workers.push({arm,child,sequence:on(child,'message',{close:['disconnect','exit']}),end:once(child,'close')})
  } finally {
    closeSync(output)
    closeSync(log)
  }
}
async function ready(worker,step) {
  const {done,value}=await worker.sequence.next()
  assert(!done && value[0].step===step,worker.arm+' stopped before step '+step)
}
const turns=[]
try {
  start(oldFile,oldSha,'A')
  start(newFile,newSha,'B')
  await Promise.all(workers.map(w=>ready(w,0)))
  for (let step=0;step<repeats*levels.length*2;step++) {
    const round=Math.floor(step/(levels.length*2))
    const column=Math.floor(step/2)%levels.length
    const changing=Boolean((step+round)%2)
    // Balance order within each level × mutation stratum over every two rounds.
    const firstIndex=(round+column+Number(changing)+Math.floor(round/2))%2
    const first=workers[firstIndex].arm
    for (const w of [workers[firstIndex],workers[1-firstIndex]]) {
      const turn=turns.length
      turns.push({step,turn,arm:w.arm,first,round,n:levels[column],changing})
      w.child.send({step,turn,first})
      await ready(w,step+1)
    }
    console.error(step+1,'/',repeats*levels.length*2,first,levels[column],changing)
  }
  for(const w of workers)w.child.send({step:turns.length/2})
  for(const w of workers)assert.deepEqual(await w.end,[0,null],w.arm+' failed')
} finally {
  for (const w of workers) if(w.child.connected)w.child.disconnect()
}
const records=workers.map(w=>JSON.parse(readFileSync(join(dest,w.arm+'.json'),'utf8')))
assert.equal(records[0].sha,oldSha)
assert.equal(records[1].sha,newSha)
for(const key of ['levels','varied','bank','cold','recheck','delayMs','writes','selectedKind','readbacks','fixture','headMode'])
  assert.deepEqual(records[0][key],records[1][key],key)
const rows=records.flatMap(r=>r.rows)
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(p*values.length)-1]
function report(group) {
  const count=fn=>group.filter(fn).length
  const wall=group.map(r=>r.ms)
  assert(wall.every(ms=>Number.isFinite(ms) && ms>=0))
  return {total:group.length,valid:count(r=>r.valid && r.validRefs),errors:count(r=>!r.valid),unexpected:count(r=>r.unexpected),
    unverified:count(r=>r.evidence==='unverified'),mismatch:count(r=>r.evidence==='mismatch'),
    firstAttempt:count(r=>r.attempts===1 && r.valid && r.validRefs),
    rechecked:count(r=>r.checked),verifiedRechecks:count(r=>r.checked?.evidence==='verified'),
    badRechecks:count(r=>records[0].recheck && r.changing && (r.checked?.evidence!=='verified'||r.checked.cardCorrect===false)),
    recheckMismatches:count(r=>r.checked?.evidence==='mismatch'),
    burstReadbackP95:percentile(group.map(r=>r.observedMs),.95),burstWithRecheckP95:percentile(group.map(r=>r.totalMs),.95),
    badRefs:count(r=>r.valid && !r.validRefs),verified:count(r=>r.evidence==='verified'),changed:count(r=>r.evidence==='changed'),
    overlappingPrior:count(r=>r.overlappingPrior),recovered:count(r=>r.attempts>1 && r.valid),
    cardCorrect:count(r=>r.cardCorrect===true),cardWrong:count(r=>r.cardCorrect===false),intervals:summarizeIntervals(group),
    p50:percentile(wall,.50),p95:percentile(wall,.95),p99:percentile(wall,.99),max:wall.reduce((a,b)=>Math.max(a,b),0)}
}
for(const t of turns) {
  const group=rows.filter(r=>r.turn===t.turn)
  assert.equal(group.length,t.n)
  assert(group.every(r=>Object.entries(t).every(([key,v])=>r[key]===v)))
  t.stats=report(group)
}
const stats={A:{},B:{}}
for(const [i,{rows:group,checks,sha,readbacks}] of records.entries()){
  const arm=workers[i].arm
  assert.equal(group.length,repeats*2*levels.reduce((a,b)=>a+b,0))
  assert.equal(checks.length,repeats*levels.length*2)
  stats[arm]={sha,readbacks,readbackChecks:checks.length,badReadbacks:checks.filter(c=>!c.valid).length,total:report(group),first:report(group.filter(r=>r.first===arm)),second:report(group.filter(r=>r.first!==arm))}
  for(const n of levels) for(const changing of [false,true]){
    const stratum=group.filter(r=>r.n===n && r.changing===changing)
    assert.equal(stratum.filter(r=>r.first===arm).length,n*repeats/2)
    stats[arm][n+'-'+changing]=report(stratum)
  }
}
const timing=pairedTiming(...records)
stats.deltaP95ms=timing.commandP95ByBurst.deltaMs
write('timing.json',timing)
write('turns.json',turns)
write('summary.json',stats)
console.log(JSON.stringify({A:stats.A.total,B:stats.B.total,delta:stats.deltaP95ms,
  byBurst:{bracket:timing.bracket,includingRecheck:timing.includingRecheck}}))
if([stats.A,stats.B].some(s=>s.total.valid!==s.total.total || s.total.unexpected || s.total.cardWrong || s.total.badRechecks || s.badReadbacks || s.total.intervals?.failed))
  process.exitCode=2
