// SPDX-License-Identifier: Apache-2.0
// Evaluation-only --import observer. Never installed or used by normal W.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

const channel = 'emx.eval.advisory-scope.v1'
const sha = value => createHash('sha256').update(value).digest('hex')
function replace(source, anchor, value) {
  if (source.split(anchor).length !== 2) throw Error('eval scope observer shape changed')
  return source.replace(anchor, value)
}

export function instrumentIdentity(source) {
  const emit = `function emxEvalScope(phase, binding, started, cwd) {
  const observer = globalThis[Symbol.for(${JSON.stringify(channel)})];
  if (!observer) throw Error('eval scope observer unavailable');
  observer.record({ phase, libraryId:binding.libraryId, projectId:binding.entry.projectId,
    libraryPath:binding.libraryPath, projectPath:binding.entry.projectPath, cwd,
    operationMs:performance.now() - started });
}
`
  let text = replace(source, 'export async function bindingFor(req, resolveCurrent) {',
    'export async function bindingFor(req, resolveCurrent) {\n  const emxScopeStarted = performance.now()')
  text = replace(text, '  return binding\n}',
    "  emxEvalScope('binding', binding, emxScopeStarted, req.cwd)\n  return binding\n}")
  text = replace(text, 'export async function confirmScope(request, resolveCurrent, binding, proof, device) {',
    'export async function confirmScope(request, resolveCurrent, binding, proof, device) {\n  const emxScopeStarted = performance.now()')
  text = replace(text, "  requireValue(proof(), 'snapshot_changed')\n}",
    "  requireValue(proof(), 'snapshot_changed')\n  emxEvalScope('confirm', current, emxScopeStarted, request.cwd)\n}")
  return emit + text
}

function installObserver(nonce) {
  const start = performance.now()
  const home = process.env.HOME
  if (!/^[a-f0-9-]{36}$/u.test(nonce) || !/^\/(?:private\/)?tmp\/emx-lab-[a-zA-Z0-9_-]{6,64}$/u.test(home) ||
      process.env.EMX_LAB_HOME !== home || process.env.EINZBERN_HOME !== join(home, '.einzbern'))
    throw Error('eval scope observer requires a disposable home')
  const observerSha256 = sha(readFileSync(new URL(import.meta.url)))
  let markerMs = 0, markers = 0, transformMs = 0, identitySha256, loaded = false
  const write = data => {
    const entered = performance.now()
    process.stderr.write(JSON.stringify({ emxEvalScope:channel, nonce, pid:process.pid,
      observerSha256, ...data }) + '\n')
    markers++
    markerMs += performance.now() - entered
  }
  globalThis[Symbol.for(channel)] = { record:write }
  registerHooks({ load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith('/engine/identity.mjs')) return result
    if (loaded) throw Error('ambiguous eval scope source')
    loaded = true
    const entered = performance.now()
    const source = String(result.source)
    identitySha256 = sha(source)
    const changed = instrumentIdentity(source)
    transformMs = performance.now() - entered
    write({ phase:'load', identitySha256, sourceUrl:url, sourceBytes:Buffer.byteLength(source),
      instrumentedSha256:sha(changed), transformMs })
    return { ...result, source:changed }
  } })
  const initializationBodyMs = performance.now() - start
  process.once('beforeExit', () => write({ phase:'summary', identitySha256,
    initializationBodyMs, transformMs, markerBuildAndWriteMs:markerMs, priorMarkers:markers,
    measuredWorkMs:initializationBodyMs + transformMs + markerMs,
    limit:'Excludes dependency import, pass-through load hooks, extra parse/compile, argument construction and this summary write. Do not subtract this from CLI latency or call it total overhead.' }))
}

if (process.env.EMX_EVAL_SCOPE_NONCE) installObserver(process.env.EMX_EVAL_SCOPE_NONCE)
