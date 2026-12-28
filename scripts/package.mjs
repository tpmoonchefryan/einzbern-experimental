import { stageManaged, managedBundle } from './managed.mjs'
import { patchNavigation } from '../hosts/navigation.mjs'
import { execFileSync } from 'node:child_process'
import { readPerformance } from './reader-performance.mjs'
import { segmentReader } from './segment-reader.mjs'
import { availabilityReader } from './darwin-availability.mjs'
import { codexReadPolicy, stageCodexReads } from './codex-read-policy.mjs'
import { gatePipeline } from './gate-pipeline.mjs'
import { legacyAcceptance } from './legacy-acceptance.mjs'
import { referenceReader } from './reference-reader.mjs'
import { referenceGuards } from './reference-guards.mjs'
import { readerAuthority } from './reader-authority.mjs'
import { recallCli, recallHook, recallLauncher } from './recall-entry.mjs'
import { createHash } from 'node:crypto'
import { cpSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempDisposableSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeInstallTreeDigest } from '../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js'
import { readUstar } from '../.baselines/einzbern/scripts/lib/tar.mjs'
import { finderMetadata } from '../engine/finder.mjs'
import { enrolledDesktopIdentity } from '../engine/peer.mjs'
import { consent } from '../traces/consent.mjs'

const base = dirname(dirname(fileURLToPath(import.meta.url)))
const { version, name } = JSON.parse(readFileSync(join(base, 'package.json')))
if (process.argv[2] !== version || !/^6\.0\.0-experimental\.[1-9]\d*$/.test(version)) throw Error('version')
const portable = process.argv[3] === '--portable'
const dest = portable ? resolve(process.argv[4]) : resolve(base, '.local', 'releases', version)
const overlay = join(dest, 'emx')
const core = '.baselines/einzbern/dist/build'
const pins = {
  'einzbern': '60bc2a9c27600a6ca4dfef08ed89a580ec01f2d479590bfa05c8593f1da8f929',
  'einzbern-hook': '97ddd16d147296aec8b7740e23097bec998a8b34f6f7d21e52da35f217e02c6f',
  'isolated-maintenance': '2e98d78df9c571888ef4632eeb29a608ee349dc530d62e7aac90ee47d70c3606',
  'library-catalog-worker': '7a38af8990985225c7f44f4703cf480a72d6e873dd1688e133b4b3d2c7c29468',
}

function replaceOnce(text, anchor, change) {
  if (text.split(anchor).length !== 2) throw Error('unexpected baseline: ' + anchor.slice(0, 68))
  return text.replace(anchor, () => change)
}

function crest(text) {
  const at = text.indexOf('async function scanLibraryCrest(')
  if (at < 0) throw Error('missing crest scanner')
  const point = text.indexOf('const hasMetadata = entries.includes("metadata");', at)
  if (point < 0 || point - at > 1300) throw Error('crest signature changed')
  return text.slice(0, point) +
    'if (entries.includes(".DS_Store") && await (' + finderMetadata.toString() +
    ')(storeRoot)) entries.splice(entries.indexOf(".DS_Store"), 1);\n    ' + text.slice(point)
}

// Both callers are downstream of an existing v2 enrollment. Keep the strict
// startup checks for new receipts and the exact historical receipt comparison.
function peerCompatibility(source, bundled) {
  const desktop = '(' + enrolledDesktopIdentity.toString() + ')'
  if (source.includes('function assertEnrolledLegacyCoordinatorReadback(')) {
    const guard = 'assertEnrolledLegacyCoordinatorReadback(coordinator, enrolledRole);'
    source = replaceOnce(source, guard, 'if (!' + desktop + '(main, coordinator, enrolledRole)) ' + guard)
  }
  if (source.includes('function resolveCodexPeerHistoricalReceipt(')) {
    const read = bundled ? '(0, codex_peer_batch_js_1.isRecognizedEnrolledThreadReadSource)' :
      'isRecognizedEnrolledThreadReadSource'
    const guard = 'coordinator?.conversationPointer !== "/result/thread/id" || !' + read + '(coordinator.sourceRef)'
    source = replaceOnce(source, guard, '((' + guard + ') && !' + desktop +
      '(main, coordinator, { mainId, coordinatorId }))')
  }
  return source
}

// Rebuild the pinned public baseline. Never package an installed device tree.
if (existsSync(dest)) throw Error('refuse to replace a release')
const upstream = JSON.parse(readFileSync(join(base, 'upstream.json')))
if ((await computeInstallTreeDigest(join(base, core))).sha256 !== upstream.buildDigest) {
  throw Error('compiled baseline differs from the pinned clean build')
}
const scratch = mkdtempDisposableSync(join(tmpdir(), 'emx-upstream-'))
try {
  const result = JSON.parse(execFileSync(process.execPath,
    [join(base, '.baselines/einzbern/scripts/pack-release.mjs'), '--out', scratch.path], { cwd: base }))
  if (result.version !== '5.11.1' || result.reasonCode !== 'RELEASE_PACKED') throw Error('unverified base')
  const top = 'einzbern-5.11.1/'
  for (const file of readUstar(gunzipSync(readFileSync(result.archive)))) {
    if (!file.path.startsWith(top)) throw Error('unexpected package root')
    if (file.path === top + 'manifest.json') continue
    const path = join(dest, file.path.slice(top.length))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.bytes, { flag: 'wx', mode: file.mode })
  }
  if ((await computeInstallTreeDigest(dest)).sha256 !== result.installTreeDigest ||
      result.installTreeDigest !== upstream.installTreeDigest) throw Error('baseline digest')
} finally {
  scratch.remove()
}
for (const item of [core, '.baselines/einzbern/scripts/policy/knowledge-provenance.json']) {
  cpSync(join(base, item), join(overlay, item), { recursive: true,
    filter: file => {
      const stat = lstatSync(file)
      if (stat.isDirectory() || stat.isFile() && /\.(?:m?js|d\.mts|json|md|yaml)$/u.test(file)) return true
      throw Error('unexpected baseline build content')
    } })
}
// Only the verified upstream Skill inside the new, private staging tree.
rmSync(join(dest, 'skill/mana-orchestrate'), { recursive: true })
const shipped = execFileSync('git', ['ls-files', '-z', '--', 'engine', 'hosts', 'runtime', 'traces',
  'training/samples.mjs', 'policies', 'emx', 'package.json', 'skill', 'scripts/service.mjs', 'scripts/dsh.mjs',
  'scripts/models.mjs', 'scripts/snapshot.mjs', 'scripts/skills.mjs', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.txt',
  'README.md', 'CHANGELOG.md', 'docs', 'distribution/models', 'upstream.json', 'examples/recall.ndjson'],
{ cwd: base, encoding: 'utf8' }).split('\0').filter(Boolean)
for (const item of shipped) {
  const from = join(base, item)
  if (!lstatSync(from).isFile()) throw Error('unexpected symlink')
  const to = join(item.startsWith('skill/') ? dest : overlay, item)
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to, { errorOnExist: true, force: false })
}
// Retain the upstream notices and canonical ABI path, with one Skill for both channels.
writeFileSync(join(dest, 'README.md'), '# Einzbern Experimental\n\nSee [the channel guide](emx/README.md) and [Mana Orchestrate](skill/mana-orchestrate/SKILL.md).\n')
cpSync(join(base, 'CHANGELOG.md'), join(dest, 'CHANGELOG.md'))
cpSync(join(base, 'NOTICE'), join(dest, 'NOTICE'))
// Public archives are platform-neutral. Local Darwin stages may add libm.
const kernel = join(overlay, 'runtime/erf')
if (!portable && process.platform === 'darwin') execFileSync('/usr/bin/cc', ['-O3', '-Wall', '-Wextra', '-dynamiclib', '-install_name',
  '@loader_path/erf.dylib', kernel + '.c', '-o', kernel + '.dylib'])
// Reading a binding must still validate the entire registry and the library
// manifest. The two project graph helpers are only used on registration.
// Keep the original checks there without loading the full query graph on W.
const registry = join(overlay, core, 'packages/core/src/registry.js')
let registrySource = readFileSync(registry, 'utf8')
for (const [name, module] of [['chainIdentity','chain-identity'],['projectLineage','project-scope']]) {
  const line = 'import { ' + name + ' } from "./' + module + '.js";'
  registrySource = replaceOnce(registrySource, line, '')
  const registration = 'export async function registerLibrary(input, home) {'
  registrySource = replaceOnce(registrySource, registration,
    registration + '\n    const { ' + name + ' } = await import("./' + module + '.js");')
}
writeFileSync(registry, registrySource)
const protocolReader = join(overlay, core, 'packages/protocol/src/index.js')
writeFileSync(protocolReader, readPerformance(readFileSync(protocolReader, 'utf8'), false))
const streamReader = join(overlay, core, 'packages/core/src/akasha.js')
writeFileSync(streamReader, segmentReader(readFileSync(streamReader, 'utf8'), false))
const availability = join(overlay, core, 'packages/core/src/source-verification-native.js')
writeFileSync(availability, availabilityReader(readFileSync(availability, 'utf8'), false))
const knowledge = join(overlay, core, 'packages/core/src/knowledge-core.js')
writeFileSync(knowledge, crest(readerAuthority(readFileSync(knowledge, 'utf8'))))
const cliSource = join(base, core, 'packages/cli/src/index.js')
writeFileSync(join(dest, 'scripts/reference-guards.mjs'), referenceGuards(readFileSync(cliSource, 'utf8')), { flag: 'wx' })
const hookLauncher = join(dest, 'launchers/hook.mjs')
writeFileSync(hookLauncher, recallLauncher(readFileSync(hookLauncher, 'utf8'), replaceOnce))
for (const module of ['codex-peer-batch.js', 'codex-peer-hooks.js']) {
  const path = join(overlay, core, 'packages/core/src', module)
  writeFileSync(path, peerCompatibility(readFileSync(path, 'utf8'), false))
}
stageCodexReads(dest, join(overlay, core, 'packages'))
stageManaged(join(overlay, core, 'packages'))
for (const [name, pin] of Object.entries(pins)) {
  const path = join(dest, 'scripts', name + '.mjs')
  const source = readFileSync(path, 'utf8')
  if (createHash('sha256').update(source).digest('hex') !== pin) throw Error('baseline drift: ' + name)
  // The distribution has its own engine identity. Keep the stable 5.11.1
  // format/writer ABI for engine.requiredVersion, stream and library manifests.
  let text = peerCompatibility(crest(source), true)
  if (name !== 'isolated-maintenance') text = codexReadPolicy(text, name + '.mjs')
  if (text.includes('async function listEngines(')) {
    const anchor = 'engineVersion: framework_version_js_1.FRAMEWORK_VERSION,\n        formatVersion: format_version_js_1.ENGINE_FORMAT_VERSION,\n        engineRoot:'
    text = replaceOnce(text, anchor, anchor.replace('framework_version_js_1.FRAMEWORK_VERSION', JSON.stringify(version)))
  }
  text = text.replaceAll('running: framework_version_js_1.FRAMEWORK_VERSION,', 'running: "' + version + '",')
  // Inside the official prompt boundary, after user-switch, peer recovery,
  // library confirmation, empty-prompt and repeated-invocation checks.
  if (name === 'einzbern-hook') {
    text = recallHook(text, replaceOnce)
    // Skip optional per-prompt traces. Preserve independent guard decisions
    // and safety diagnostics, including blocked writes and denied dispatch.
    const note = 'function noteRecall(device, event, cwd, reasonCode, host, observation, versions = {}) {'
    text = replaceOnce(text, note, note + '\n    if (!/(?:DENIED|FAILED|BLOCKED|INVALID|ERROR)/u.test(reasonCode) && !(' +
      consent.toString() + ')()) return;')
    const guard = 'const authorityPromise = (0, recall_authority_js_1.readRecallAuthority)(library.libraryPath);'
    text = replaceOnce(text, guard, `if (request.event === 'UserPromptSubmit') {
        const bridge = await import('../emx/hosts/bridge.mjs').catch(() => null)
        const response = await bridge?.attempt({ host: request.host, project: projectId ?? null, cwd: request.cwd,
            workspace: library.libraryPath, query: prompt, session: request.session, at }, undefined, request.emxReceipt)
        if (response) {
            const lines = response.context
            return lines.length ? { answer: { lines, output: hookProtocolOutput(request.host, request.event, lines) },
                reasonCode: "HOOK_RECALL_ANSWERED" } : { answer: null, reasonCode: "HOOK_RECALL_NO_HITS",
                ...request.emxReceipt?.notice(prompt, lines, response.perPromptBytes) }
        }
    }
    ` + guard)
    const hookFailure = 'noteRecall(device, event, directory, typeof error?.reasonCode === "string" ? error.reasonCode : UNCODED_FAILURE, host, observation, versions);'
    text = replaceOnce(text, hookFailure, 'emxReceipt?.failed();\n                ' + hookFailure)
    const nativeMiss = 'answer: null,\n            reasonCode: "HOOK_RECALL_NO_HITS"'
    text = replaceOnce(text, nativeMiss, nativeMiss + ',\n            ...projectId ? request.emxReceipt?.notice(prompt, lines, perPromptBytes) : {}')
    const prompt = 'const operation = () => promptRecallOutcome({'
    const begin = 'let outcome;\n            let observation;'
    text = replaceOnce(text, begin, begin + `
            const emxReceipt = name === 'UserPromptSubmit'
                ? await import('../emx/hosts/bridge.mjs').then(b => b.beginDelivery(host)).catch(() => null) : null;`)
    text = replaceOnce(text, prompt, prompt + '\n                    emxReceipt, session: body.session_id,')
    const reminders = 'const reminders = await reminderLines();\n            if (reminders.length)'
    text = replaceOnce(text, reminders, `const renderEmxReply = async () => {
            const reminders = await reminderLines();
            if (outcome.reasonCode === "HOOK_RECALL_NO_HITS" && outcome.decisionReminder)
                reminders.push(outcome.decisionReminder.message);
            if (reminders.length)`)
    const reply = 'return `${outcome.answer.output}\\n`;'
    text = replaceOnce(text, reply, reply + `
            };
            if (emxReceipt && (outcome.reasonCode === "HOOK_RECALL_ANSWERED" || outcome.reasonCode === "HOOK_RECALL_NO_HITS"))
                return emxReceipt.hook(outcome.answer?.lines ?? [], renderEmxReply);
            return renderEmxReply();`)
  }
  if (name === 'einzbern') {
    text = recallCli(text, replaceOnce)
    const admission = 'const codexAdmission = values["codex-admission"] === undefined ? undefined :'
    text = replaceOnce(text, admission, `const codexAdmission = values["codex-admission"] === undefined ?
            (executionTarget === "traditional" ? await import('../emx/engine/codex-admission.mjs')
              .then(module => module.observeCodex(projectPath)).catch(() => undefined) : undefined) :`)
    const start = 'const { authorityState, result, state, cards, scopeExcerptBytes, perPromptBytes, metadataOnly, languageAnswer } = await readRecallQuery(workspace, query, {'
    text = replaceOnce(text, start, `const bridge = await import('../emx/hosts/bridge.mjs').catch(() => null)
    const emxReceipt = values.view === 'preview' ? null : bridge?.beginDelivery('cli')
    try {
    const response = await bridge?.cliAttempt(values, emxReceipt)
    if (response) {
        const warning = emxReceipt?.notice(query, response.context, response.perPromptBytes)
        io.write((0, index_js_1.canonicalJson)(warning ? { ...response, ...warning } : response))
        await emxReceipt?.finish(response.context, response.recallCounts?.eligible)
        return
    }
    ` + start)
    const candidates = 'schemaVersion: "tcrn.recall-candidates.v1",\n            reasonCode: result.reasonCode,'
    text = replaceOnce(text, candidates, candidates + `
            ...values["project-id"] && cardStatus === "valid" && decisions === "valid" && governance === undefined
                ? emxReceipt?.notice(query, context, perPromptBytes) : {},`)
    const nativeCandidates = 'userKnowledgeReasonCode: cards.stores.user.reasonCode\n        }));\n        return;\n    }\n    if (result.explanation !== undefined)'
    text = replaceOnce(text, nativeCandidates, nativeCandidates.replace('return;', 'await emxReceipt?.finish(context, result.indexed);\n        return;'))
    const agentOutput = 'requiredBytes: bytes\n        }));\n        return;\n    }\n    io.write((0, index_js_1.canonicalJson)({\n        schemaVersion: "tcrn.recall.v1"'
    text = replaceOnce(text, agentOutput, agentOutput.replace('return;', `const withheld = bytes > runtime_output_limit_js_1.AGENT_OUTPUT_MAX_BYTES;
        await emxReceipt?.finish(withheld ? [] : context, result.indexed, withheld);
        return;`))
    const fullOutput = 'perPromptBytes,\n        context\n    }));\n}\nasync function runRecallCommand'
    text = replaceOnce(text, fullOutput, fullOutput.replace('\n}', '\n    await emxReceipt?.finish(context, result.indexed);\n    } catch (error) { emxReceipt?.failed(); throw error }\n}'))
    const cli = 'async function runCliUnobserved(arguments_, io) {'
    text = replaceOnce(text, cli, cli + `
    if (arguments_.length === 1 && arguments_[0] === 'emx-codex-admission') {
        const { observeCodex } = await import('../emx/engine/codex-admission.mjs')
        io.write(JSON.stringify(await observeCodex(process.cwd())) + '\\n')
        return
    }
    if (['emx-status', 'emx-warm', 'emx-advise', 'emx-event', 'emx-telemetry'].includes(arguments_[0])) {
        const { manual } = await import('../emx/hosts/bridge.mjs')
        io.write(JSON.stringify(await manual(arguments_)) + '\\n')
        return
    }
    if (arguments_[0] === 'emx-quarantine-finder') {
        if (arguments_.length !== 5 || arguments_[1] !== '--verified-backup') throw Error('verified backup and actor required')
        const { quarantine } = await import('../emx/engine/recovery.mjs')
        const answer = await quarantine(process.cwd(), arguments_[2], arguments_[3], arguments_[4])
        io.write(JSON.stringify(answer) + '\\n')
        return
    }`)
  }
  text = patchNavigation(name, managedBundle(text))
  if (name === 'einzbern') {
    // Keep the backup identity check bound to the real executing module.
    // Both that module and the canonical entry must be in the verified tree.
    text = replaceOnce(text, '(0, node_path_1.basename)(modulePath) !== "einzbern.mjs"',
      '(0, node_path_1.basename)(modulePath) !== "einzbern-core.mjs"')
    text = replaceOnce(text, 'if (version !== index_js_1.FRAMEWORK_VERSION)',
      'if (version !== ' + JSON.stringify(version) + ')')
    text = replaceOnce(text, 'engineVersion: index_js_1.FRAMEWORK_VERSION,\n        engineCommit: null,',
      'engineVersion: version,\n        engineCommit: null,')
    text = replaceOnce(text, 'if (!first.entries.some((entry) => entry.path === "scripts/einzbern.mjs"))',
      'if (!["scripts/einzbern.mjs", "scripts/einzbern-core.mjs"].every(path => first.entries.some(entry => entry.path === path)))')
    text = legacyAcceptance(gatePipeline(text))
    const reader = segmentReader(readPerformance(referenceReader(text), true), true)
    writeFileSync(join(dest, 'scripts/einzbern-core.mjs'), availabilityReader(reader, true), { flag: 'wx' })
    text = readFileSync(join(base, 'scripts/entry.mjs'), 'utf8')
  }
  writeFileSync(path, text)
}
writeFileSync(join(overlay, 'release.json'), JSON.stringify({ version, base: '5.11.1', channel: name }) + '\n')
console.log(JSON.stringify({ dest, version, ...await computeInstallTreeDigest(dest) }))
