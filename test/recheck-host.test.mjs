// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { closeSync, mkdtempDisposableSync, openSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { recheckEvents } from '../hosts/recheck.mjs'
import { readTaskInput } from '../hosts/task-input.mjs'

const topic = { type: 'topic', text: '光谱仪标定' }
const clue = { type: 'followup', text: '为什么？', evidence: { type: 'error', text: '参考表缺少波长列' } }
const run = (events, hosted) => recheckEvents({ session: 'optics-demo', events }, hosted)

function answer(context, head = 'a'.repeat(64)) {
  return {
    response: { schemaVersion: 'tcrn.recall-candidates.v1', workspaceId: 'lab', headEventHash: head,
      context, perPromptBytes: 1600 },
    diagnostic: { slot: 'R', route: 'native', head },
  }
}

test('a task window searches only its last clue and keeps ordinary R evidence', async () => {
  const requests = []
  const wire = answer(['候选甲'])
  const result = await run([topic, { type: 'result', text: '旧设备' }, clue], request => {
    requests.push(request)
    return wire
  })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].query, '光谱仪标定\n为什么？\n参考表缺少波长列')
  assert.equal(result.action, 'recall')
  assert.equal(result.advisory, true)
  assert.deepEqual(result.recall, wire.response)
  assert.equal(JSON.stringify(result).includes('参考表缺少波长列'), false)
})

test('the host suppresses previously delivered unions but preserves new mandatory groups and heads', async () => {
  const history = [topic]
  for (const [text, row] of [['sensor', 'A'], ['reference', 'B']]) {
    const event = { type: 'result', text }
    const { deliveryKey } = await run([...history, event], () => answer([row]))
    history.push({ ...event, deliveryKey })
  }
  const events = [...history, clue]
  assert.deepEqual(await run(events, () => answer(['B', 'A'])),
    { action: 'silent', attempted: true, reason: 'already_shown' })
  assert.deepEqual((await run(events, () => answer(['B', 'C']))).recall.context, ['B', 'C'])
  assert.deepEqual((await run(events, () => answer(['B', 'A'], 'b'.repeat(64)))).recall.context, ['B', 'A'])
})

test('stale turns, recursion, mixed sessions and overlong windows cannot reach R', async () => {
  let calls = 0
  const search = () => { calls++ }
  for (const event of [{ ...clue, turn: 4 }, { ...clue, evidence: { ...clue.evidence, source: 'recheck' } },
    { type: 'result', text: 'prior response', has_recall_output: true }]) {
    const result = await run([{ ...topic, turn: 4 }, event], search)
    assert.equal(result.attempted, false)
  }
  for (const events of [[topic, { ...clue, session: 'other' }], [{ ...topic, host: 'other' }, clue],
    [topic, { ...clue, evidence: { ...clue.evidence, session: 'other' } }],
    [topic, { ...clue, text: 'a'.repeat(4097) }], Array(65).fill(clue), []]) {
    await assert.rejects(run(events, search))
  }
  assert.equal(calls, 0)
})

test('incomplete, mismatched and over-budget R replies cannot become visible advice', async () => {
  for (const change of [
    wire => { wire.diagnostic.slot = 'W' },
    wire => { wire.diagnostic.head = 'older' },
    wire => { wire.diagnostic.route = 'deferred' },
    wire => { wire.response.perPromptBytes = 2 },
    wire => { wire.response.governanceReview = { reasonCode: 'GOVERNANCE_INCOMPLETE' } },
    wire => { wire.response.context = [null] },
  ]) {
    const wire = answer(['甲'])
    change(wire)
    assert.deepEqual(await run([topic, clue], () => wire),
      { action: 'silent', attempted: true, reason: 'invalid_recall' })
  }
  const wire = answer([])
  wire.response.withheld = 'mandatory_over_budget'
  assert.deepEqual(await run([topic, clue], () => wire),
    { action: 'silent', attempted: true, reason: 'mandatory_over_budget' })
})

test('task stdin rejects invalid UTF-8, parser excerpts and oversized input', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-events-'))
  t.after(() => dir.remove())
  const file = join(dir.path, 'input')
  const parse = input => {
    writeFileSync(file, input)
    const fd = openSync(file, 'r')
    try { return readTaskInput(fd) } finally { closeSync(fd) }
  }
  assert.deepEqual(parse(JSON.stringify(clue)), clue)
  assert.deepEqual(parse('{}' + ' '.repeat(65534)), {})
  assert.throws(() => parse('PRIVATE_INPUT'), { message: 'invalid_task_input' })
  assert.throws(() => parse(Buffer.from([34, 255, 34])), { message: 'invalid_task_input' })
  assert.throws(() => parse(' '.repeat(65537)), { message: 'task_input_too_large' })
})
