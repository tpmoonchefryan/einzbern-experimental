// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { checkFormat, checkTestWiring, helperInput } from '../scripts/experimental-gate.mjs'
import { inspectPrivacy } from '../scripts/experimental-gate-privacy.mjs'

const root = resolve(import.meta.dirname, '..')

test('format and test wiring reject malformed content and tests outside the CI runner', () => {
  checkFormat('file.json', '{\n  "a": 1\n}\n')
  for (const input of ['{}', '{}\n\n', '{} \n', '{}\r\n', '{"a":1}\n', 'bad\n'])
    assert.throws(() => checkFormat('file.json', input))
  const command = 'node --test test/*.test.mjs'
  const ci = '  npm test\n'
  const file = 'test/entry.test.mjs'
  assert.deepEqual(checkTestWiring([file], command, ci), { tests: 1 })
  for (const extra of ['test/nested/x.test.mjs', 'test/orphan.mjs', 'scripts/o.test.mjs'])
    assert.throws(() => checkTestWiring([file, extra], command, ci))
  assert.throws(() => checkTestWiring([], command, ci))
  assert.throws(() => checkTestWiring([file], command, '  # npm test\n'))
  assert.throws(() => checkTestWiring([file], 'node --test', ci))
})

test('privacy classifications are exact by path, content and occurrence', () => {
  const file = 'test/gate-scope.test.mjs'
  const sample = readFileSync(join(root, file), 'utf8').split('\n').find(line => line.includes('user.email='))
  assert(sample)
  assert.deepEqual(inspectPrivacy([[file, sample]]), { entries: 2, classified: 1, findings: [] })
  for (const source of [['test/other.mjs', sample], [file, sample + ' '], [file, sample + '\n' + sample]])
    assert(inspectPrivacy([source]).findings.includes('EMAIL_IDENTIFIER:source:' + source[0]))
})

test('a helper archive check must be unique, successful, untruncated and local to the current run', () => {
  const name = 'emx:helper-archive'
  const runId = '20261228T000000Z-0123456789ab'
  for (const gates of [[], [{ name }, { name }], [{ name, ok: false }], [{ name, ok: true, truncated: true }],
    [{ name, ok: true, truncated: false, sourceRunId: runId }]])
    assert.throws(() => helperInput({ runId, gates }))
  assert.throws(() => helperInput({ runId: '../other', gates: [] }))
})

test('the native reporter fails missing, empty, skipped, pending or failing tests', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-reporter-'))
  t.after(() => temp.remove())
  const file = join(temp.path, 'sample.test.mjs')
  function run(body) {
    writeFileSync(file, "import test from 'node:test'\n" + body + '\n')
    const result = spawnSync(process.execPath,
      ['--test', '--test-reporter=./scripts/experimental-gate-reporter.mjs', file], {
        cwd: root, env: { HOME: temp.path, PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000,
      })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return { status: result.status, summary: JSON.parse(result.stdout.trim().split('\n').at(-1)) }
  }
  const pass = run("test('ok', () => {})")
  assert.equal(pass.status, 0)
  assert.equal(pass.summary.passed, 1)
  for (const body of ['', "test.skip('skipped', () => {})", "test.todo('pending')", "test('bad', () => { throw Error() })"]) {
    const bad = run(body)
    assert.notEqual(bad.status, 0)
    assert(bad.summary.incomplete.length)
  }
})
