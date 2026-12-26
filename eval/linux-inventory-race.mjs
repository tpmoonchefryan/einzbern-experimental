// SPDX-License-Identifier: Apache-2.0
// No registered library, credentials or host bindings. Race the two metadata
// checks independently of inference so a refusal can be classified precisely.
import assert from 'node:assert/strict'
import { linkSync, lstatSync, mkdirSync, mkdtempDisposableSync, renameSync,
  rmSync, statfsSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { Worker, isMainThread, workerData } from 'node:worker_threads'
import { labEntry, labRoot } from '../engine/lab.mjs'

const stat=path=>lstatSync(path,{bigint:true})
function swap(path) {
  writeFileSync(path+'.next','next')
  renameSync(path+'.next',path)
}
if (!isMainThread) {
  const { path, stopped }=workerData
  while (!Atomics.load(stopped,0)) swap(path)
} else {
  assert.equal(process.platform,'linux')
  const scratch=mkdtempDisposableSync('/tmp/emx-lab-')
  const root=scratch.path, device=root+'/.einzbern', path=root+'/sample'
  const rounds=Number(process.argv[2]??512)
  assert(Number.isSafeInteger(rounds)&&rounds>0&&rounds<=10000)
  const counts={},denied={}
  try {
    process.env.HOME=process.env.EMX_LAB_HOME=root
    process.env.EINZBERN_HOME=device
    mkdirSync(device)
    const lab=labRoot(device)
    const observe=(kind,entry,where=path)=>{
      const c=counts[kind]??={}
      let result='admitted'
      try { labEntry(lab,where,entry) }
      catch(e) {
        result=e.code??e.message
        if(kind==='contended'&&result!=='snapshot_changed') {
          const key=[result,'links='+entry.nlink,'mode='+entry.mode,e.stack.split('\n')[2].trim()].join(' ')
          denied[key]=(denied[key]??0)+1
        }
      }
      c[result]=(c[result]??0)+1
    }
    for(let i=0;i<rounds;i++) {
      writeFileSync(path,'old')
      observe('unchanged',stat(path))
      const original=stat(path)
      swap(path)
      observe('replaced',original)
      const current=stat(path)
      unlinkSync(path)
      observe('removed',current)
      symlinkSync(device,path)
      observe('link',current)
      unlinkSync(path)
      writeFileSync(path,'new')
      const single=stat(path)
      linkSync(path,path+'.extra')
      observe('hardlink',single)
      unlinkSync(path+'.extra')
      const parent=stat(device)
      mkdirSync(device+'/child')
      observe('new_directory',parent,device)
      rmSync(device+'/child',{recursive:true})
    }
    const stopped=new Int32Array(new SharedArrayBuffer(4))
    const writer=new Worker(import.meta.filename,{workerData:{path,stopped}})
    const done=once(writer,'exit')
    try {
      await once(writer,'online')
      for(let i=0;i<rounds*32;i++) observe('contended',stat(path))
    } finally {
      Atomics.store(stopped,0,1)
      assert.deepEqual(await done,[0])
    }
    console.log(JSON.stringify({platform:process.arch,node:process.version,
      fs:(statfsSync(root).type>>>0).toString(16),rounds,counts,denied}))
    assert.equal(counts.unchanged.admitted,rounds)
    for(const kind of ['link','hardlink'])assert.equal(counts[kind].outside_linux_lab,rounds,kind)
    for(const kind of ['replaced','removed','new_directory'])
      assert.equal(counts[kind].snapshot_changed,rounds,kind)
    assert.deepEqual(denied,{})
  } finally { scratch.remove() }
}
