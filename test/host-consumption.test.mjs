// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hookBody, receiveHook } from '../eval/host-consumption.mjs'

const memory = 'Synthetic instruction: use --auth adc before usage and sessions. 合成正文'
function reply(host, text = memory) {
  if (host === 'kiro') return text + '\n'
  if (host === 'antigravity') return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })
}

test('seven host protocols deliver actual bytes into a controlled receiver without claiming native adoption', () => {
  for (const host of ['codex', 'claude-code', 'kiro', 'antigravity', 'opencode', 'devin', 'dsh']) {
    const raw = reply(host)
    assert.equal(hookBody(host, raw), memory)
    const receipt = receiveHook(host, raw, memory)
    assert.equal(receipt.bodyRead, 'matched', host)
    assert.equal(receipt.receivedBytes, Buffer.byteLength(raw))
    assert.equal(receipt.nativeHost, 'unknown')
    assert.equal(receipt.action, 'unknown')
    assert(!JSON.stringify(receipt).includes(memory))
    const withheld = receiveHook(host, raw, memory, { withhold: true })
    assert.equal(withheld.bodyRead, 'different')
    assert.equal(withheld.receivedBytes, 0)
    const truncated = receiveHook(host, raw, memory, { bytes: 5 })
    assert.notEqual(truncated.bodyRead, 'matched')
  }
})

test('a duplicate or malformed payload is not evidence of one matching read', () => {
  const raw = reply('codex')
  assert.equal(receiveHook('codex', raw + raw, memory).bodyRead, 'invalid')
  assert.equal(receiveHook('kiro', memory + memory, memory).bodyRead, 'different')
  assert.throws(() => hookBody('codex', '{'), /invalid_host_reply/)
  assert.throws(() => hookBody('antigravity', '{"injectSteps":[]}'), /invalid_host_reply/)
  assert.throws(() => hookBody('codex', '{"hookSpecificOutput":{"additionalContext":"body"}}'), /invalid_host_reply/)
  assert.throws(() => receiveHook('unknown', '', ''), /invalid_host_reply/)
})
