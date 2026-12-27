// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { adviceScope } from '../eval/advisory-heads.mjs'
import { instrumentIdentity } from '../eval/advisory-scope.mjs'

test('scope observation refuses an unknown identity module shape', () => {
  assert.throws(()=>instrumentIdentity('export const unrelated = true'),/scope observer shape/)
})

test('the isolated preload observes real resolved and confirmed bindings without a model or protocol edit', t => {
  if (!['linux','darwin'].includes(process.platform)) return t.skip('unsupported fixture platform')
  const scratch=mkdtempDisposableSync('/tmp/emx-lab-')
  t.after(()=>scratch.remove())
  const home=realpathSync(scratch.path),device=join(home,'.einzbern'),cwd=join(home,'project')
  if (process.platform==='darwin' && statfsSync(home).type!==0x1a) return t.skip('APFS fixture required')
  mkdirSync(device,{mode:0o700});mkdirSync(cwd,{mode:0o700})
  const nonce=randomUUID(),observer=new URL('../eval/advisory-scope.mjs',import.meta.url)
  const identity=new URL('../engine/identity.mjs',import.meta.url)
  const core=new URL('../.baselines/einzbern/dist/build/packages/core/src/ether-library.js',import.meta.url)
  const code=`
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    import {createLibrary} from ${JSON.stringify(core.href)};
    import {bindingFor,sourceProof,confirmScope} from ${JSON.stringify(identity.href)};
    const home=process.env.HOME,device=process.env.EINZBERN_HOME,at='2026-01-01T00:00:00Z';
    const lib=join(home,'library'),projectId='project:'+'a'.repeat(24);
    const {manifest:{libraryId}}=await createLibrary(lib,{createdAt:at});
    writeFileSync(join(device,'registry.json'),JSON.stringify({schemaVersion:'einzbern.registry.v2',entries:[
      {libraryId,projectPath:'../project',libraryPath:'../library',projectId,gitRemote:null,cloudHosted:false,registeredAt:at}]}));
    const request={cwd:process.cwd()};
    const binding=await bindingFor(request),proof=await sourceProof(binding,device);
    await confirmScope(request,undefined,binding,proof,device);
    process.stdout.write(JSON.stringify({workspaceId:binding.libraryId,projectId:binding.entry.projectId}));
  `
  const child=spawnSync(process.execPath,['--import',observer.href,'--input-type=module','--eval',code],{
    cwd,env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,EMX_LAB_HOME:home,EINZBERN_HOME:device,
      EMX_EVAL_SCOPE_NONCE:nonce},encoding:'utf8',timeout:30000,
  })
  assert.equal(child.status,0,child.stderr)
  const events=child.stderr.trim().split('\n').map(JSON.parse)
  const expected=JSON.parse(child.stdout)
  const observed=adviceScope({response:{suggestions:[],headEventHash:'1'.repeat(64),
    governanceReview:{targetProjectId:expected.projectId}}},
    {nonce,pid:child.pid,observerSha256:events[0].observerSha256,
      expectedIdentitySha256:createHash('sha256').update(readFileSync(identity)).digest('hex'),events},expected)
  assert.equal(observed.error,undefined)
  assert.deepEqual(observed.observedBinding,expected)
  assert.equal(observed.responseBinding.workspaceId,null)
  assert(observed.proof.bindingCalls>=2 && observed.proof.confirmations>=1)
  const summary=events.find(row=>row.phase==='summary')
  assert(Number.isFinite(summary.measuredWorkMs) && summary.measuredWorkMs>=0)
  assert(readFileSync(identity,'utf8').includes("requireValue(proof(), 'snapshot_changed')"))

  const damaged=mkdtempDisposableSync('/tmp/emx-lab-')
  t.after(()=>damaged.remove())
  const changedHome=realpathSync(damaged.path),changedDevice=join(changedHome,'.einzbern')
  const changedCwd=join(changedHome,'project')
  mkdirSync(changedDevice,{mode:0o700});mkdirSync(changedCwd,{mode:0o700})
  const changedCode=code.replace('await confirmScope(request,undefined,binding,proof,device);',`
    writeFileSync(join(lib,'changed-after-proof'),'changed');
    let refused=false;
    try { await confirmScope(request,undefined,binding,proof,device); }
    catch(error) { if(error.message!=='snapshot_changed') throw error; refused=true; }
    if(!refused) throw Error('stale source was accepted');
  `)
  const denied=spawnSync(process.execPath,['--import',observer.href,'--input-type=module','--eval',changedCode],{
    cwd:changedCwd,env:{PATH:process.env.PATH,HOME:changedHome,TMPDIR:changedHome,EMX_LAB_HOME:changedHome,
      EINZBERN_HOME:changedDevice,EMX_EVAL_SCOPE_NONCE:nonce},encoding:'utf8',timeout:30000,
  })
  assert.equal(denied.status,0,denied.stderr)
  const refusedEvents=denied.stderr.trim().split('\n').map(JSON.parse)
  assert(!refusedEvents.some(row=>row.phase==='confirm'))
  assert.equal(adviceScope({response:{suggestions:[],governanceReview:{targetProjectId:expected.projectId}}},
    {nonce,pid:denied.pid,observerSha256:refusedEvents[0].observerSha256,
      expectedIdentitySha256:events[0].identitySha256,events:refusedEvents},JSON.parse(denied.stdout)).error,'missing')
})
