// SPDX-License-Identifier: Apache-2.0
// Stage-only adaptation of the digest-pinned modular and bundled 5.11.1 readers.
// Native identity observations share a directory with the obsolete polling
// cursor. Preserve child provenance and leave the old cursor untouched for rollback.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function edit(text, anchor, replacement) {
  const matches = typeof anchor === 'string' ? text.split(anchor).length - 1 : [...text.matchAll(anchor)].length
  if (matches !== 1) throw Error('unexpected Codex read baseline: ' + String(anchor).slice(0, 72))
  return text.replace(anchor, replacement)
}

function queryModule(text, bundled) {
  const prefix = bundled ? '' : 'export '
  const spawn = bundled ? '(0, codex_tool_identity_js_1.isCodexNativeSpawn)' : 'isCodexNativeSpawn'
  // Keep appQueryName, codexToolResult, actor, directory and the *original*
  // observeChild implementation (including validation of prior observations).
  text = edit(text, /const reason = "End this waiting loop\.[\s\S]*?(?=const object = )/gu, '')
  text = edit(text, /async function readState\(file, owner\)[\s\S]*?(?=async function observeChild\()/gu, '')
  text = edit(text, /async function resetForNativeEvent\(device, owner\)[\s\S]*?command: "einzbern codex query guard"\s*\}\);\n\}/gu,
    `${prefix}async function runCodexQueryGuard(event, body, device) {
    const unchanged = { reasonCode: "HOOK_PEER_NOT_APPLICABLE", output: null };
    if (!text(body.session_id)) return unchanged;
    if (event === "SubagentStart" && text(body.agent_id)) {
        await observeChild(device, { sessionId: body.session_id, agentId: null }, body.agent_id, body);
        return { reasonCode: "HOOK_QUERY_NATIVE_CHILD_OBSERVED", output: null };
    }
    if (event === "PostToolUse" && ${spawn}(body.tool_name)) {
        const result = codexToolResult(body.tool_response);
        const id = result?.agent_id ?? result?.task_name;
        if (text(id)) await observeChild(device, actor(body), id, { tool: body.tool_name, result });
        return unchanged;
    }
    if (event !== "PreToolUse" && event !== "PostToolUse") return unchanged;
    const roster = ["list_agents", "collaboration.list_agents", "collaboration__list_agents",
        "multi_agent_v1.list_agents", "multi_agent_v1__list_agents"].includes(body.tool_name);
    return roster || appQueryName(body.tool_name)
        ? { reasonCode: "HOOK_QUERY_HOST_MANAGED", output: null } : unchanged;
}`)
  if (!bundled) text = edit(text, 'import { withFileLock } from "./file-lock.js";\n', '')
  return text
}

// Batch adoption, progression, delivery reminders and spawn checks depend on
// the legacy native-children classification. They must never use read scope.
function splitPolicy(text, bundled) {
  const prefix = bundled ? '' : 'export '
  text = edit(text, /    const query = await ([^\n]+?)\(event, body, device, async \(ownChild\)[^\n]+\.scope\);/gu,
    '    const query = await $1(event, body, device);')
  text = edit(text, 'async function resolveCodexPollingPolicy(device, sessionId, agentId, ownChild = false) {',
    `async function resolveCodexPollingPolicy(device, sessionId, agentId) {
    const { mode } = await resolveCodexCoordinationPolicy(device, sessionId, agentId);
    return { mode, scope: "authorized-conversations", reasonCode: "CODEX_POLLING_HOST_MANAGED" };
}
${prefix}async function resolveCodexCoordinationPolicy(device, sessionId, agentId) {`)
  if (bundled) text = edit(text, 'exports.resolveCodexPollingPolicy = resolveCodexPollingPolicy;',
    'exports.resolveCodexPollingPolicy = resolveCodexPollingPolicy;\nexports.resolveCodexCoordinationPolicy = resolveCodexCoordinationPolicy;')
  text = edit(text, /        if \(ownChild && !settings\.allowNonCoordinatorPolling\)[\s\S]*?reasonCode: "CODEX_POLLING_DISABLED"\s*\};/gu,
    `    }
    return { mode: "dual-conversation", scope: "none", reasonCode: "CODEX_PEER_NOT_ENROLLED" };`)
  return text
}

export function codexReadPolicy(text, name) {
  const bundled = name.endsWith('.mjs')
  const peer = bundled || name === 'codex-peer-hooks.js'
  if (bundled || name === 'codex-query-guard.js') text = queryModule(text, bundled)
  if (peer) text = splitPolicy(text, bundled)
  if (name === 'native-tool-commands.js') {
    text = edit(text, 'resolveCodexPeerHistoricalReceipt, resolveCodexPollingPolicy }',
      'resolveCodexPeerHistoricalReceipt, resolveCodexPollingPolicy, resolveCodexCoordinationPolicy }')
  }
  if (name === 'codex-batch-run.js') text = edit(text, 'readCodexPeerRole, resolveCodexPollingPolicy }',
    'readCodexPeerRole, resolveCodexCoordinationPolicy }')
  // Only checks of actor or coordinator scope/mode change callee. The CLI's
  // public policy query still uses resolveCodexPollingPolicy(context.home ...).
  const callers = /resolveCodexPollingPolicy(?=\)?\(device, (?:sessionId|body\.session_id|actor|coordinator)\)\)\.(?:scope|mode))/gu
  const count = { 'einzbern-hook.mjs': 5, 'einzbern.mjs': 7, 'library-catalog-worker.mjs': 7,
    'codex-peer-hooks.js': 3, 'codex-batch-run.js': 2, 'native-tool-commands.js': 2 }
  if ((text.match(callers) ?? []).length !== (count[name] ?? 0)) throw Error('Codex coordination callers: ' + name)
  text = text.replace(callers, 'resolveCodexCoordinationPolicy')
  if (['configuration-contract.js', 'einzbern.mjs', 'library-catalog-worker.mjs'].includes(name)) {
    text = edit(text, 'codex-peer-hooks.ts polling policy and codex-query-guard.ts continuation gate',
      'machine-settings.ts legacy value retained for rollback only')
    text = edit(text, 'codex-peer-hooks.ts Codex workflow-mode and polling-scope resolver',
      'codex-peer-hooks.ts legacy coordination mode and batch authority')
  }
  return text
}

export function stageCodexReads(dest, packages) {
  function patch(root, name, transform) {
    const file = join(root, name)
    writeFileSync(file, transform(readFileSync(file, 'utf8')))
  }
  for (const name of ['codex-query-guard.js', 'codex-peer-hooks.js', 'codex-batch-run.js',
    'configuration-contract.js', 'native-tool-commands.js']) {
    patch(packages, (name === 'native-tool-commands.js' ? 'cli' : 'core') + '/src/' + name,
      text => codexReadPolicy(text, name))
  }
  const reads = 'Codex controls visibility and authorization for list_threads, read_thread, wait_threads and native agent lists. ' +
    'Since Experimental.5, the engine adds no role, roster, result-state or repetition limit to these reads. ' +
    'They grant no permission to dispatch, send, change settings or write governance records.'
  patch(dest, 'specs/engine-hook-events-v2.md', s => edit(s,
    /Codex `read_thread` and `wait_threads` use a separate durable query guard[\s\S]*?(?=Before a coordinator ends,)/gu,
    reads + '\n\nNative spawn and SubagentStart still record child identities. PostToolUse still advances authorized batches. ' +
    'Legacy query state is ignored and preserved across restarts.\n\n'))
  patch(dest, 'specs/batch-execution-v1.md', s => edit(s,
    /With the legacy defaults\n`true`\/`false`, the registered root receives[\s\S]*?(?=Work status,)/gu, reads + '\n'))
  patch(dest, 'specs/settings-catalog-v1.md', s => edit(s,
    /thread to its Engine library\/project\/work scope and receives only[\s\S]*?does not migrate or rewrite them\./gu,
    'thread to its Engine library/project/work scope. This binding leaves device settings unchanged.\n' +
    '- `execution.codexAllowNonCoordinatorPolling`: legacy device boolean, default `false`. ' +
    'Stored for rollback only. Both values and the unset case leave read access to Codex.'))
  patch(dest, 'docs/codex-native-controller.md', s => edit(s,
    /#### Legacy peer conversation polling[\s\S]*?(?=The coordinator batch entry remains available)/gu,
    '#### Read-only Codex queries\n\n' + reads + '\n\n' +
    '`execution-codex-polling-policy` reports `authorized-conversations` within host permissions. ' +
    '`execution.codexAllowNonCoordinatorPolling` is retained for rollback only. ' +
    '`execution.codexDualConversation` still governs legacy coordination.\n\n'))
  for (const file of ['atelier/portal.mjs', 'atelier/atelier/copy.mjs']) patch(dest, file, s => edit(s,
    /"setting.execution.codexAllowNonCoordinatorPolling": \["Polling by other Codex agents",[^\n]+?\]/gu,
    '"setting.execution.codexAllowNonCoordinatorPolling": ["Legacy polling setting (rollback only)", "旧轮询设置（仅供回切）", "旧ポーリング設定（切り戻し専用）", "이전 폴링 설정(롤백 전용)", "Ancien réglage de sondage (retour uniquement)"]'))
}
