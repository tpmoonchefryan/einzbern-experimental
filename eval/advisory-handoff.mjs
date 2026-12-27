// SPDX-License-Identifier: Apache-2.0
// Offline installed-package check. Only the isolated test CLI is paused, at the
// import of the generation builder. The service and installed files are unmodified.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'

process.umask(0o077)
const [file, hash, models, installer] = process.argv.slice(2)
assert(file && models && /^[0-9a-f]{64}$/u.test(hash))
const archive = resolve(file)
const version = archive.split('/').at(-1).replace('.community.tar.gz', '')
const scratch = mkdtempDisposableSync('/tmp/emx-lab-')
const root = realpathSync(scratch.path)
const cwd = join(root, 'workspace')
const app = join(root, '.local/share/emx')
const device = join(root, '.einzbern')
const cli = join(device, 'engine/einzbern.mjs')
const library = join(root, 'library')
const loader = join(root, 'pause.mjs')
const uv = item => execFileSync('uv', [item,'dir'], { encoding:'utf8' }).trim()
const env = { PATH:process.env.PATH, HOME:root, TMPDIR:root, EINZBERN_HOME:device,
  EMX_LAB_HOME:root, EMX_DIAGNOSTIC:'1', UV_OFFLINE:'1', UV_CACHE_DIR:uv('cache'), UV_PYTHON_INSTALL_DIR:uv('python') }
const exec = promisify(execFile)
const options = { cwd, env, encoding:'utf8', timeout:150000, maxBuffer:32 * 1024 ** 2 }
const call = async (args, command = cli) =>
  JSON.parse((await exec(process.execPath, [command,...args], options)).stdout)
const now = () => new Date().toISOString()
const children = new Set()
const fake = `import { registerHooks } from 'node:module'
import { existsSync, writeFileSync } from 'node:fs'
const stop = process.env.BARRIER
const flag = new Int32Array(new SharedArrayBuffer(4))
let seen = false
registerHooks({ load(url, context, next) {
  if (!seen && url.endsWith('/emx/engine/generation.mjs')) {
    seen = true
    writeFileSync(stop, '', { flag:'wx' })
    const end = Date.now() + 25000
    while (!existsSync(stop+'.go') && Date.now() < end) Atomics.wait(flag, 0, 0, 25)
    if (!existsSync(stop+'.go')) throw Error('test barrier not released')
  }
  return next(url, context)
}})`
let server
try {
  mkdirSync(cwd)
  writeFileSync(loader, fake)
  const install = await call(['--version',version,'--archive',archive,'--sha256',hash,'--model-archive',resolve(models)],
    installer ? resolve(installer) : resolve(import.meta.dirname,'../skill/mana-orchestrate/scripts/install.mjs'))
  assert(install.ok && install.archiveSha256 === hash && install.current.version === version)
  await call(['init','--workspace',library,'--project',cwd,'--at',now(),'--project-name','Socket checks','--cloud-hosted','false'])
  const info = () => call(['rule-list','--project',cwd])
  const project = (await info()).projectId
  await call(['knowledge-init','--workspace',library,'--acknowledge-disposable','true'])
  const flags = ['--workspace',library,'--project-id',project]
  let seq = 0, last
  async function mutate() {
    const id = ++seq
    const result = await call(['minutes-record',...flags,'--at',now(),'--actor','agent:lab',
      '--external-key','LATE-'+id,'--title','Transport record '+id,'--summary','Delivery '+id,
      '--decisions','Store the transfer number '+id,...(last ? ['--supersedes', last+'#D1=D1'] : [])])
    assert(result.localCommitted && result.verifiedReadback)
    last = result.ids[0]
    return (await info()).headEventHash
  }
  await mutate()
  assert(existsSync(join(device,'device.json')))
  server = spawn(process.execPath,[join(device,'engine',version,'emx/hosts/memory.mjs')],{cwd:app,env,stdio:['ignore','ignore','inherit']})
  for(let i=0; i<300; i++) {
    await pause(100)
    assert.equal(server.exitCode, null)
    if(existsSync(join(app,'memory.sock')) && (await call(['emx-status'])).response.ready) break
  }
  const status = (await call(['emx-status'])).response
  assert(status.ready && status.enabled && !status.telemetry)
  const seen = new Set()
  function advise(name, i, barrier) {
    const start = Date.now()
    const p = exec(process.execPath,[...(barrier ? ['--import',loader] : []),cli,'emx-advise','minutes'],
      { ...options, env:barrier ? { ...env, BARRIER:barrier } : env, timeout:75000 })
    const c = p.child
    children.add(c)
    c.once('close',() => children.delete(c))
    c.stdin.on('error',()=>{})
    c.stdin.end('Synthetic delivery review '+name+' '+i)
    const result = p.then(({stdout}) => ({...JSON.parse(stdout),elapsed:Date.now()-start}), e => {
      const line = e.stderr?.split('\n').find(x => x.startsWith('{"route"'))
      return {failed:true, code:e.code, signal:e.signal, diagnostic:line && JSON.parse(line), elapsed:Date.now()-start}
    })
    return { c, result }
  }
  const rows = []
  for(const name of ['wait','lost','write','disabled']) {
    assert((await call(['emx-warm','--wait'])).indexReady)
    const before = await mutate()
    const barrier = join(root, name+'.pause')
    const first = advise(name,0,barrier)
    for(let i=0; i<300 && !existsSync(barrier); i++) await pause(20)
    assert(existsSync(barrier) && first.c.exitCode === null)
    const rest = Array.from({length:15}, (_,i) => advise(name,i+1))
    await pause(name === 'wait' ? 9500 : 1200)
    assert(rest.every(r => r.c.exitCode === null), 'a follower started a duplicate build')
    if(name === 'write') await mutate()
    if(name === 'disabled') writeFileSync(join(device,'user-disabled'), '', { flag:'wx' })
    const time = Date.now()
    if(name === 'lost') assert(first.c.kill('SIGKILL'))
    else writeFileSync(barrier+'.go', '', { flag:'wx' })
    const results = await Promise.all([first.result, ...rest.map(r => r.result)])
    const recovery = Date.now() - time
    if(name === 'disabled') {
      // A disabled launcher will not return rule-list. Restore only our test
      // marker after ALL in-flight advisory clients have exited.
      assert(results.every(r => r.failed && !r.response && ['snapshot_changed','inactive'].includes(r.diagnostic?.reason)),
        JSON.stringify(results.map(r => [r.failed,r.code,r.diagnostic?.reason,r.reasonCode])))
      unlinkSync(join(device,'user-disabled'))
    }
    const after = (await info()).headEventHash
    assert(before && after)
    assert.equal(before !== after, name === 'write', name)
    if(name === 'disabled') {
      rows.push({name,denied:results.length,recovery})
      continue
    }
    if(name === 'lost') assert.equal(results[0].signal, 'SIGKILL')
    const good = results.slice(name === 'lost' ? 1 : 0)
    for (const r of good) {
      const d = r.diagnostic, body = r.response
      assert(!r.failed && d?.route === 'model' && d.slot === 'W' && d.head === after &&
        body.headEventHash === after && body.governanceReview.targetProjectId === project &&
        d.count === 1 && d.policy === 'lora' && d.trace && !seen.has(d.trace) &&
        Array.isArray(body.suggestions) && body.suggestions.every(ref => ref === last+'#D1'))
      seen.add(d.trace)
    }
    const shared = good.filter(r => r.diagnostic.workerTiming?.sharedProjection).length
    const rebuilt = good.filter(r => r.diagnostic.timings?.projection > 0).length
    const retried = good.filter(r => r.diagnostic.attempts > 1).length
    if(name === 'wait') assert(shared === 15 && rebuilt === 1 && !retried)
    if(name === 'lost') assert(rebuilt === 1 && retried === 15 && recovery < 8000)
    if(name === 'write')
      assert(retried === 16 && good.every(r => r.diagnostic.retries[0] === 'snapshot_changed'))
    const causes = {}
    for (const r of good) for (const reason of r.diagnostic.retries) causes[reason] = (causes[reason] ?? 0) + 1
    rows.push({name, verified:good.length, shared, rebuilt, retried, causes, recovery,
      max:Math.max(...good.map(r => r.elapsed))})
  }
  assert(!existsSync(join(app,'events.sqlite')))
  console.log(JSON.stringify({version, hash, installed:install.installTreeDigest, rows},null,2))
} finally {
  for (const c of children) if (c.exitCode === null && !c.signalCode) c.kill()
  if (server && server.exitCode === null && !server.signalCode) {
    const end = once(server,'exit')
    server.kill()
    await end
  }
  scratch.remove()
}
