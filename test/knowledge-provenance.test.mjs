// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
import { assemble } from '../engine/library.mjs'
import { prepare } from '../engine/generation.mjs'
import { decide } from '../policies/resident.mjs'

const work = { id:'work:owned', externalKey:'PROJECT-WORK-OWNED', kind:'Initiative', revision:1,
  title:'Deliver network health checks', relations:{forward:{decidedIn:['minutes:old']}} }
const minutes = [{ id:'minutes:old', externalKey:'OLD', title:'Prior contract', decisions:[
  {number:1,status:'obsolete',text:'Old limit',supersededBy:{decision:'minutes:current#D1'}},
  {number:2,status:'valid',text:'Keep secondary requirement'}] },
  {id:'minutes:current',externalKey:'CURRENT',title:'Current contract',decisions:[{number:1,status:'valid',text:'Use current limit'}]}]
function pool(sourceReferences, linkedDecisionIds = []) {
  return assemble({projectId:'project:p'},'head',minutes,[work],{
    project:{reason:'KNOWLEDGE_LIST_READY',records:[{metadata:{id:'knowledge:note',externalKey:'NOTE',
      scope:'project',projectId:'project:p',subject:'Route dampening cooldown [PROJECT-WORK-OWNED]',
      summary:'Bounded cooldown',snippet:'cooldown=7',sourceReferences,linkedDecisionIds}}]},
    user:{reason:'KNOWLEDGE_LIST_READY',records:[]}}).candidates
}
const refs = ['work:owned','minutes:current#D1','minutes:old#D2','knowledge:note']
async function run(p, limit=8, budget=1600) {
  const g=prepare({pool:p,projectId:'project:p',workspaceId:'workspace:w',header:{headEventHash:'head',perPromptBytes:budget}},()=>true)
  let calls=0
  const runtime={readPolicy:'fusion',async projected(){calls++;return {abstain:false,reason_code:'RANKED',ranked:refs.map((ref,i)=>({ref,score:1-i*.1})),matched_refs:[]}}}
  const result=await decide(g,runtime,{slot:'R',query:'network health checks before traffic shift',limit})
  assert.equal(calls,1)
  return result
}
test('file provenance permits the already ranked tagged note after a complete current pair',async()=>{
  const p=pool(['spec-1440.json']);assert.deepEqual(p.at(-1).decidedIn,[])
  const r=await run(p);assert.equal(r.trace.model.selection,'linked_project_note')
  assert.deepEqual(new Set(r.result.refs),new Set(refs));assert(r.result.refs.includes('minutes:current#D1'))
})
test('relative file citations preserve text/revision while never resolving as decision links',()=>{
  for(const file of ['spec.json','docs/requirements.md','./facts.txt','project/file:notes.json']){
    const p=pool([file]);assert.deepEqual(p.at(-1).decidedIn,[]);assert(p.at(-1).text.includes('cooldown=7'))
    assert.deepEqual(prepare({pool:p},()=>true).constraints('network').links.get('work:owned'),['minutes:current#D1'])
  }
})
test('all non-file locators and typed decision IDs retain the conservative own-relation veto',async()=>{
  for(const [sources,links] of [[['minutes:current#D1'],[]],[['https://example.invalid/source'],[]],[['urn:source:item'],[]],[['spec.json'],['decision:012345678901234567890123']],[['spec.json','minutes:current#D1'],[]]]){
    const p=pool(sources,links);assert(p.at(-1).decidedIn.length>0);const r=await run(p)
    assert(!r.result.refs.includes('knowledge:note'));assert.notEqual(r.trace.model.selection,'linked_project_note')
  }
})
test('the normal slot and byte limits still prevent optional note delivery',async()=>{
  const p=pool(['spec.json']);assert(!(await run(p,3)).result.refs.includes('knowledge:note'))
  const full=await run(p);const budget=Buffer.byteLength(full.response.context.slice(0,3).join('\n'))
  assert(!(await run(p,8,budget)).result.refs.includes('knowledge:note'))
})
test('unmarked and independently linked cards remain ineligible as optional corroboration',async()=>{
  const p=pool(['spec.json']);for(const change of [{title:'Unmarked note'},{scope:'user'},{decidedIn:['minutes:missing']}]){
    assert(!(await run(p.map(x=>x.kind==='card'?{...x,...change}:x))).result.refs.includes('knowledge:note'))
  }
})
