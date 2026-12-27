// SPDX-License-Identifier: Apache-2.0
// Controlled host substitute. This proves receipt by this process only; native
// host consumption and adoption require their own evidence.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const hosts = new Set(['codex', 'claude-code', 'kiro', 'antigravity', 'opencode', 'devin', 'dsh'])
const digest = text => createHash('sha256').update(text).digest('hex')

export function hookBody(host, output) {
  if (!hosts.has(host) || typeof output !== 'string') throw Error('invalid_host_reply')
  if (host === 'kiro') return output.endsWith('\n') ? output.slice(0, -1) : output
  if (!output) return ''
  let value
  try { value = JSON.parse(output) } catch { throw Error('invalid_host_reply') }
  if (host === 'antigravity') {
    const steps = value?.injectSteps
    if (!Array.isArray(steps) || steps.length !== 1 ||
        typeof steps[0]?.systemMessage?.systemMessage !== 'string') throw Error('invalid_host_reply')
    return steps[0].systemMessage.systemMessage
  }
  const hook = value?.hookSpecificOutput
  if (hook?.hookEventName !== 'UserPromptSubmit' || typeof hook.additionalContext !== 'string')
    throw Error('invalid_host_reply')
  return hook.additionalContext
}

// The child parses bytes actually received on stdin. It reports bounded counts
// and a digest only, never the memory body or any suggested command.
export function receiveHook(host, output, expected, { withhold = false, bytes } = {}) {
  if (!hosts.has(host) || typeof output !== 'string' || typeof expected !== 'string' ||
      bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) throw Error('invalid_host_reply')
  const wire = Buffer.from(withhold ? '' : output)
  const sent = bytes === undefined ? wire : wire.subarray(0, bytes)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs'
    import { createHash } from 'node:crypto'
    import { hookBody } from ${JSON.stringify(import.meta.url)}
    const data = readFileSync(0)
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
      const body = hookBody(process.argv[1], text)
      console.log(JSON.stringify({ receivedBytes: data.length,
        bodyBytes: Buffer.byteLength(body), bodyDigest: createHash('sha256').update(body).digest('hex') }))
    } catch { console.log(JSON.stringify({ receivedBytes: data.length, reason: 'invalid_host_reply' })) }
  `, host], { input: sent, encoding: 'utf8', timeout: 5000, maxBuffer: 4096 })
  if (child.status !== 0 || child.error || !child.stdout.trim())
    return { transport: 'unknown', bodyRead: 'unknown', nativeHost: 'unknown', reason: 'receiver_failed' }
  const receipt = JSON.parse(child.stdout)
  const matched = receipt.bodyDigest === digest(expected) && receipt.bodyBytes === Buffer.byteLength(expected)
  return { transport: 'controlled-stdin', bodyRead: receipt.reason ? 'invalid' : matched ? 'matched' : 'different',
    nativeHost: 'unknown', action: 'unknown', ...receipt }
}
