// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdtempDisposableSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { selection, CHANNEL_VERSION as version } from '../skill/mana-orchestrate/scripts/install.mjs'
import { scoreTrial } from '../eval/trial.mjs'
import { createIndex, pinnedResponse } from '../policies/availability.mjs'
import { prepare } from '../engine/generation.mjs'
import { labRoot } from '../engine/lab.mjs'

function sample(valid = () => true) {
  const pool = [
    { kind: 'work', key:'INIT-3', recordKind:'Initiative', ref:'work:1', title:'one', status:'valid', decidedIn:['minutes:a'] },
    { kind:'minutes', key:'MA', ref:'minutes:a#D1', title:'old', status:'obsolete', successor:'minutes:b#D2' },
    { kind:'minutes', key:'MB', ref:'minutes:b#D2', title:'second', status:'obsolete', successor:'minutes:c#D1' },
    { kind:'minutes', key:'MC', ref:'minutes:c#D1', title:'current', status:'valid' },
  ]
  return prepare({pool,header:{headEventHash:'h',perPromptBytes:1600,governanceReview:{references:[]}}},valid)
}

test('timeout and rules rescue deliver the entire successor chain endpoint within both budgets', () => {
  const gen = sample()
  const req = {host:'cli',query:'review INIT-3'}
  const hits = pinnedResponse(gen,req).context
  assert.equal(hits.length,2)
  assert(hits[0].includes('work:1') && hits[1].includes('minutes:c#D1'))
  assert.equal(pinnedResponse(gen,{...req,query:'MA#D1'}).context[0], hits[1])
  assert.equal(pinnedResponse(gen,{...req,query:'unknown'}),undefined)
  assert.deepEqual(pinnedResponse(gen,{...req,limit:1}).context,[])
  gen.header.perPromptBytes=1
  assert.deepEqual(pinnedResponse(gen,req).context,[])
  gen.header.governanceReview.references.push('mandatory')
  assert.equal(pinnedResponse(gen,{...req,host:'codex'}),undefined)
  assert.throws(()=>pinnedResponse(sample(()=>false),req), /snapshot_changed/)
})

test('a slow initial index survives a deadline, shares duplicate jobs and retries a failed projection', async () => {
  let resume, n=0
  const wait = new Promise(r=>{resume=r})
  const index = createIndex(sample(), async (slot,pool)=>{
    n++
    assert(pool.every(c=>c.status==='valid'))
    if(slot==='W') throw Error('probe')
    await wait
  })
  assert.deepEqual(index.state(),{R:'cold',minutes:'cold',card:'cold'})
  const first=index.start('R')
  assert.equal(first,index.start('R'))
  assert.equal(await index.wait('R',1),false)
  assert.equal(index.state().R,'building')
  resume()
  await first
  assert.equal(n,1)
  assert.equal(await index.wait('R',100),true)
  await assert.rejects(index.start('minutes'),/probe/)
  assert.equal(index.state().minutes,'failed')
  await assert.rejects(index.start('minutes'),/probe/)
  assert.equal(n,3)
  await index.start('card')
  assert.equal(index.state().card,'ready')
  await assert.rejects(createIndex(sample(()=>false),()=>{}).start('R'), /snapshot_changed/)
})

test('single Skill selects pinned stable or candidate protocol before network or model setup', t=>{
  assert.deepEqual(readdirSync('skill'),['mana-orchestrate'])
  const s=readFileSync('skill/mana-orchestrate/SKILL.md','utf8')
  assert(s.startsWith('---\nname: mana-orchestrate\n') && s.includes('engine-list'))
  assert.equal(selection(['--version','5.11.1']).channel,'stable')
  assert.equal(selection(['--version',version]).channel,'experimental')
  assert.throws(()=>selection(['--version',version,'--switch-from','invalid']))
  assert.throws(()=>selection(['--version','5.11.1','--no-models']))
  const tmp=mkdtempDisposableSync(join(tmpdir(),'emx-switch-'))
  t.after(()=>tmp.remove())
  const home=tmp.path
  mkdirSync(join(home,'.einzbern/engine'),{recursive:true})
  const current=join(home,'.einzbern/engine/current')
  const active=join(home,'.local/share/emx')
  mkdirSync(active,{recursive:true})
  function rejected(args,code) {
    const x=spawnSync(process.execPath,['skill/mana-orchestrate/scripts/install.mjs',...args],
      {env:{HOME:home,PATH:process.env.PATH},encoding:'utf8',timeout:5000})
    assert.equal(x.status,1)
    assert.equal(JSON.parse(x.stderr).reasonCode,code)
  }
  writeFileSync(current,JSON.stringify({schemaVersion:'einzbern.engine-current.v1',version}))
  rejected(['--version','5.11.1'],'INSTALL_CHANNEL_CHANGE_REQUIRED')
  writeFileSync(current,JSON.stringify({schemaVersion:'einzbern.engine-current.v1',version:'5.11.1'}))
  rejected(['--version',version],'INSTALL_CHANNEL_CHANGE_REQUIRED')
  writeFileSync(join(active,'active.json'),'{}')
  rejected(['--version','5.11.1'],'EXPERIMENTAL_SERVICE_ACTIVE')
  rejected(['--version',version,'--switch-from','5.11.1'],'EXPERIMENTAL_SERVICE_ACTIVE')
  assert.equal(JSON.parse(readFileSync(current)).version,'5.11.1')
  assert.throws(()=>labRoot(join(home,'.einzbern'),home),/isolated_linux_home_required/)
})

test('a missing arm, duplicated trace, fallback-only D and violated invariants cannot count as passing evidence',async()=>{
  const plan={type:'plan',case:1,fixture:'a'.repeat(64),seed:0}
  const end={type:'end',case:1,arm:'A',passed:true,rework:0,tokens:1,violations:[],evidence:'c'.repeat(64)}
  const request={type:'request',case:1,arm:'D',slot:'R',route:'rules-pinned',head:'b'.repeat(64),trace:'d'.repeat(64),ms:23}
  const finish={...end,arm:'D'}
  const rows=[plan,end,request,finish]
  const r=await scoreTrial(rows)
  assert.equal(r.complete,false)
  assert.equal(r.summary.D.passed,0)
  assert.equal(r.summary.D.fallback,1)
  assert.equal(r.summary.B.missing,1)
  await assert.rejects(scoreTrial([plan,request,request]))
  await assert.rejects(scoreTrial([plan,{...request,text:'forbidden'}]))
  const bad=await scoreTrial([plan,{...request,route:'model'},{...finish,violations:['guard']}])
  assert(!bad.noRecordedViolations && !bad.summary.D.passed)
})
