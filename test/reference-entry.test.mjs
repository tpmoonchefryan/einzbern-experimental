// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { referenceGuards } from '../scripts/reference-guards.mjs'
import { dispatchReference, readFromBundle } from '../hosts/reference-entry.mjs'
import { canonicalJson } from '../.baselines/einzbern/dist/build/packages/protocol/src/index.js'

const packages = new URL('../.baselines/einzbern/dist/build/packages/', import.meta.url)
const source = readFileSync(new URL('cli/src/index.js', packages), 'utf8')
const generated = referenceGuards(source).replaceAll('../emx/.baselines/einzbern/dist/build/packages/', packages.href)
const guards = await import('data:text/javascript;base64,' + Buffer.from(generated).toString('base64'))

const ref = 'knowledge:' + 'b'.repeat(24)
const at = '2026-01-01T00:00:00Z'
const args = ['recall-read', '--workspace=/library', '--at', at, '--refs', ref]
const request = { workspace:'/library', at, refs:[ref], full:false }
const reply = { schemaVersion:'tcrn.recall-read.v1', reasonCode:'RECALL_READ_READY',
  workspaceId:'library:' + '1'.repeat(24), headEventHash:'a'.repeat(64), version:1, full:false,
  records:[{ ok:true, ref, kind:'card', record:{ id:ref, body:'Use the bracket.' } }] }

function isolate(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'reference-entry-'))
  const previous = process.env
  const home = realpathSync(temp.path)
  const device = join(home,'.einzbern')
  mkdirSync(device)
  process.env = { HOME:home, EINZBERN_HOME:device, PATH:previous.PATH }
  t.after(() => {
    process.env = previous
    temp.remove()
  })
  return device
}
const unexpected = () => assert.fail('unexpected path')

test('the generated reader uses the original references, entity extension and protected output keys', () => {
  assert.throws(() => referenceGuards(source + ' '), /unverified/)
  for (const kind of ['project', 'work', 'tool', 'minutes'])
    assert.equal(guards.recallReadReference(kind + ':' + 'c'.repeat(24)).kind, kind)
  assert.equal(guards.recallReadReference('user/' + ref).user, true)
  assert.equal(guards.recallReadReference('minutes:' + 'b'.repeat(24) + '#D2').kind,'minutes')
  for (const invalid of ['user/project:a', 'tool:a#D1', 'user/work:a', 'knowledge:a#D1', 'minutes:a#D0'])
    assert.throws(() => guards.recallReadReference(invalid), { reasonCode:'CLI_ARGUMENT_MALFORMED' })
  for (const record of [{ activationState:true }, { subState:'pending_host_approval' }])
    assert.throws(() => guards.assertDeclaredOutputCategory('recall-read', canonicalJson({ record })),
      { reasonCode:'CLI_AUTHORITY_OUTPUT_UNDECLARED' })
  guards.assertDeclaredOutputCategory('recall-read', canonicalJson({ body:'hookFired' }))
})

test('scope, unsupported flags, malformed input, native and disabled calls go to the full CLI', async t => {
  const device = isolate(t)
  const route = input => dispatchReference(input, guards, () => 'core', unexpected, unexpected)
  const variants = [
    ['--governance-project-id','project:x'], ['--target-project-id','project:x'],
    ['--head-event-hash','a'.repeat(64)], ['--at',at], ['--full','1'], ['--help'], ['-h'], ['--extra=x'],
  ]
  for (const extra of variants) assert.equal(await route([...args,...extra]), 'core')
  for (const value of ['-', ref + ',', 'user/minutes:x#D1', 'bad', Array(65).fill(ref).join(',')])
    assert.equal(await route([...args.slice(0,-1), value]), 'core')
  assert.equal(await route(args.map(x => x===at?'bad':x)), 'core')
  assert.equal(await route(args.map(x => x.startsWith('--workspace')?'--workspace=relative':x)), 'core')
  process.env.EMX_NATIVE_RECALL = '1'
  assert.equal(await route(args), 'core')
  delete process.env.EMX_NATIVE_RECALL
  writeFileSync(join(device,'user-disabled'),'')
  assert.equal(await route(args), 'core')
})

test('a resident miss does not reissue that read through the bundle or affect other requests', async t => {
  isolate(t)
  let issued = 0
  const miss = async input => {
    assert.deepEqual(input,request)
    issued++
  }
  const runCore = async () => {
    assert.equal(await readFromBundle({ ...request, refs:[ref] }, unexpected), undefined)
    for (const change of [{ at:'2026-01-01T00:00:01Z' }, { full:true }, { workspace:'/other' }, { refs:[ref,ref] }])
      assert.equal(await readFromBundle({ ...request,...change }, () => 'other'), 'other')
    return 'fallback'
  }
  assert.equal(await dispatchReference(args, guards, runCore, unexpected, miss), 'fallback')
  assert.equal(issued, 1)
  assert.equal(await readFromBundle(request, () => 'independent'), 'independent')
})

test('emit canonical bytes once after guards, log only on opt-in and stop if disabled in flight', async t => {
  const device = isolate(t)
  const log = join(device,'log/recall-read.ndjson')
  const output = []
  const write = bytes => output.push(bytes)
  const service = async input => {
    assert.deepEqual(input, request)
    return reply
  }
  await dispatchReference(args, guards, unexpected, write, service)
  assert.deepEqual(output, [canonicalJson(reply)])
  assert(!existsSync(log))
  process.env.EINZBERN_RECALL_OBSERVATION = '1'
  await dispatchReference(args, guards, unexpected, write, service)
  assert.deepEqual(JSON.parse(readFileSync(log,'utf8')).references, [ref])
  await assert.rejects(dispatchReference(args, guards, unexpected, write,
    async () => ({ ...reply, nested:{ hookFired:true } })), { reasonCode:'CLI_AUTHORITY_OUTPUT_UNDECLARED' })
  const result = await dispatchReference(args, guards, () => 'off', write, async () => {
    writeFileSync(join(device,'user-disabled'),'')
    return reply
  })
  assert.equal(result, 'off')
  assert.deepEqual(output, [canonicalJson(reply), canonicalJson(reply)])
})
