// SPDX-License-Identifier: Apache-2.0
// Build-time patch. The portable archive embeds source only. Do not import
// project or user code to preflight a rule-list or a body read.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const pinned = '7ef1401f3b8e74023a6a3e90a4bb302d398054109373baf03300f9ae75ada8e5'
export const helper = readFileSync(new URL('./darwin-availability.rb', import.meta.url), 'utf8')

// Inline this function with the checked reader. Return an Apple-format reply
// only for definite classifications. Any missing runtime, malformed answer or
// unavailable metadata leaves the pinned JXA probe in charge. A positive
// SF_DATALESS result always reaches the original blocking path.
export function emxAvailability(request, count, script, run, observe, classify) {
  if (count < 1 || count > 64 || Buffer.byteLength(request) > 131072) return
  const start = performance.now()
  try {
    const p = run('/usr/bin/ruby', ['--disable-gems', '--disable-rubyopt', '-e', script], {
      input:request, encoding:'utf8', stdio:'pipe', cwd:'/', env:{ PATH:'/usr/bin:/bin', LC_ALL:'C' },
      timeout:1500, maxBuffer:65536 + count * 24576,
    })
    observe(Buffer.byteLength(script), Buffer.byteLength(request),
      Buffer.byteLength(p.stdout ?? '') + Buffer.byteLength(p.stderr ?? ''), performance.now() - start)
    if (p.status !== 0 || p.error || p.signal) return
    const result = JSON.parse(p.stdout)
    if (result?.schemaVersion !== 'einzbern.darwin-source-identity.v1' || result.preflight !== true ||
        result.ioPolicyResult !== 0 || !Array.isArray(result.files) || result.files.length !== count) return
    const states = result.files.map(row => classify(row?.file))
    if (states.includes('dataless') || states.every(s => s === 'available')) return result
  } catch {
    // A failed optional probe never grants permission to read the source.
  }
}

export function availabilityReader(source, bundled) {
  if (!bundled && createHash('sha256').update(source).digest('hex') !== pinned)
    throw Error('unverified source availability reader')
  const helperAnchor = 'async function runDarwinHelper(files, preflight = false) {'
  const spawn = bundled ? 'node_child_process_1.spawnSync' : 'spawnSync'
  const observe = bundled ? 'recall_observation_js_1.observeVerificationHelper' : 'observeVerificationHelper'
  const anchor = '    const started = performance.now();\n    const result = ' +
    (bundled ? '(0, ' + spawn + ')' : spawn) + '("/usr/bin/osascript", ['
  const check = 'const value = await runDarwinHelper(files, true);'
  if ([helperAnchor, anchor, check].some(s => source.split(s).length !== 2) ||
      source.indexOf(anchor) < source.indexOf(helperAnchor) || source.indexOf(check) < source.indexOf(anchor))
    throw Error('source availability reader shape changed')
  const commands = bundled ? ['rule-list', 'recall-read'] : ['emx-advise', 'emx-warm', 'recall']
  const probe = '    if (preflight === true && process.platform === "darwin" && ' +
    JSON.stringify(commands) + '.includes(process.argv[2])) {\n' +
    '        const emx = emxAvailability(request, files.length, ' + JSON.stringify(helper) + ', ' +
    spawn + ', ' + observe + ', classifyDarwinFileAvailability);\n' +
    '        if (emx) return emx;\n' +
    '    }\n'
  return source.replace(helperAnchor, () => emxAvailability.toString() + '\n' + helperAnchor)
    .replace(anchor, () => probe + anchor)
}
