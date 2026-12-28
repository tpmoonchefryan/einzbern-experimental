// SPDX-License-Identifier: Apache-2.0
// node eval/recall-entry.mjs <portable package root>
// Exercises packaged CLI and host protocol without a daemon, enrollment or user data.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, readFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const pkg = realpathSync(process.argv[2])
const { version } = JSON.parse(readFileSync(join(pkg, 'emx/release.json')))
assert.match(version, /^6\.0\.0-experimental\.\d+$/u)
const at = () => new Date().toISOString()
const query = 'Colab A100 monitoring'
const userQuery = 'Notebook keyboard shortcuts'
const sha = text => createHash('sha256').update(text).digest('hex')

test('recall across directories in a synthetic device', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'entry-'))
  t.after(() => temp.remove())
  const home = realpathSync(temp.path)
  const device = join(home, '.einzbern')
  const engine = join(device, 'engine')
  cpSync(join(pkg, 'launchers'), engine, { recursive:true })
  cpSync(pkg, join(engine, version), { recursive:true })
  writeFileSync(join(engine, 'current'), JSON.stringify({ schemaVersion:'einzbern.engine-current.v1', version }))
  const workspace = join(home, 'library')
  const dirs = ['original', 'other', 'outside', 'second'].map(name => join(home, name))
  const [original, other, outside, second] = dirs
  for (const path of dirs) mkdirSync(path)

  function execute(cwd, args, prompt, native) {
    const env = { HOME:home, EINZBERN_HOME:device, TMPDIR:home, PATH:process.env.PATH }
    if (native) env.EMX_NATIVE_RECALL = '1'
    if (prompt) env.EINZBERN_HOST = 'codex'
    const script = join(engine, prompt ? 'hook.mjs' : 'einzbern.mjs')
    const input = prompt ? JSON.stringify({ cwd, prompt, hook_event_name:'UserPromptSubmit' }) : ''
    const result = spawnSync(process.execPath, [script, ...args], { cwd, env, input, timeout:30000, encoding:'utf8' })
    assert.ifError(result.error)
    return result
  }
  function cli(cwd, args, native = false) {
    const r = execute(cwd, args, null, native)
    assert.equal(r.status, 0, args[0] + ' ' + r.stderr + r.stdout)
    const value = JSON.parse(r.stdout)
    assert.notEqual(value.ok, false, r.stdout)
    return value
  }
  function hook(cwd, prompt) {
    const r = execute(cwd, ['user-prompt-submit'], prompt)
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? '' : ''
  }
  const recall = prompt => ['recall','--query',prompt,'--view','candidates','--at',at()]
  const read = ref => ['recall-read','--refs',ref,'--full','true','--at',at()]
  function blocked(cwd, reason, ref) {
    for (const args of [recall(query), read(ref)]) {
      const r = execute(cwd, args)
      const reply = JSON.parse(r.stdout.trim() || r.stderr.trim())
      assert.equal(reply.reasonCode, reason, JSON.stringify(reply))
      assert(!reply.context && !reply.records)
    }
    assert.equal(hook(cwd, query), '')
  }
  await t.test('no registered library', () =>
    blocked(outside, 'LIBRARY_NOT_REGISTERED', 'knowledge:aaaaaaaaaaaaaaaaaaaaaaaa'))
  const init = (cwd, path) => cli(cwd, ['init','--project',cwd,'--project-name','Synthetic lab',
    '--workspace',path,'--at',at(),'--cloud-hosted','false'])
  init(original, workspace)
  const id = cli(original, ['rule-list','--project',original]).projectId
  const otherId = cli(original, ['project-create','--workspace',workspace,'--at',at(),
    '--external-key','OTHER-LAB','--name','Other studio','--actor','agent:fixture']).ids[0]
  assert(id && otherId && id !== otherId)
  cli(other, ['library-register','--library',workspace,'--project',other,'--project-id',otherId,
    '--at',at(),'--cloud-hosted','false'])
  assert.equal(cli(other, ['rule-list','--project',other]).projectId, otherId)
  cli(original, ['knowledge-init','--workspace',workspace,'--acknowledge-disposable','true'])
  function card(key, prompt, body, user = false) {
    const receipt = cli(original, ['knowledge-create','--workspace',workspace,'--project-id',user ? '-' : id,
      '--at',at(),'--scope',user ? 'user' : 'project','--external-key',key,'--role-scopes','-',
      '--category','workflow','--kind','fact','--tags','fixture','--subject',prompt,'--summary',prompt,
      '--snippet','Open the synthetic guide','--accountable-owner-id','owner:fixture','--source-references','-',
      '--retrieval','default','--freshness','fresh','--last-verified','-','--stale-days','-',
      '--export','metadata-only','--body',body])
    assert(receipt.localCommitted && receipt.verifiedReadback && receipt.id)
    return { prompt, body, ref:(user ? 'user/' : '') + receipt.id }
  }
  const colab = card('LAB-A100', query, 'Check synthetic runtime status before monitoring.')
  const keyboard = card('LAB-KEYS', userQuery, 'Open the synthetic shortcuts panel.', true)
  for (const cwd of [original, other, outside]) {
    for (const { prompt, body, ref } of [colab, keyboard]) {
      const label = cwd.slice(home.length + 1) + ' ' + prompt
      for (const native of [false, true]) {
        await t.test(label + (native ? ' forced native' : ' CLI'), probe => {
          const candidate = cli(cwd, recall(prompt), native)
          assert(candidate.context.join('\n').includes(ref), JSON.stringify(candidate))
          const answer = cli(cwd, read(ref), native)
          assert(candidate.headEventHash && candidate.workspaceId)
          assert.equal(answer.headEventHash, candidate.headEventHash)
          assert.equal(answer.workspaceId, candidate.workspaceId)
          assert.equal(answer.records.length, 1)
          const [row] = answer.records
          assert(row.ok && row.ref === ref, JSON.stringify(row))
          assert.equal(row.record.revision, 1)
          assert.equal(row.record.body, body)
          assert.equal(row.record.bodySha256, sha(body))
          probe.diagnostic(JSON.stringify({ version, ref, revision:row.record.revision,
            bodySha256:row.record.bodySha256, headEventHash:candidate.headEventHash }))
        })
      }
      await t.test(label + ' Codex hook', () => {
        const context = hook(cwd, prompt)
        assert(context.includes(ref), JSON.stringify(context))
      })
    }
  }
  await t.test('recall never registers the outside directory', () => {
    const r = execute(outside, ['library-resolve','--cwd',outside])
    assert.match(r.stderr + r.stdout, /LIBRARY_NOT_REGISTERED/u)
  })
  const marker = join(device, 'user-disabled')
  writeFileSync(marker, '', { flag:'wx' })
  await t.test('disabled', () => blocked(outside, 'USER_DISABLED', colab.ref))
  unlinkSync(marker)
  init(second, join(home, 'second-library'))
  await t.test('a different registered library does not return the first library card', () => {
    const candidate = cli(second, recall(query))
    assert(!candidate.context.join('\n').includes(colab.ref))
    assert(!hook(second, query).includes(colab.ref))
  })
  await t.test('ambiguous libraries', () => blocked(outside, 'LIBRARY_AMBIGUOUS', colab.ref))
  await t.test('registered entry still resolves uniquely', () => {
    assert(cli(original, recall(query)).context.join('\n').includes(colab.ref))
  })
})
