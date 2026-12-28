// SPDX-License-Identifier: Apache-2.0
// Offline checks for the Experimental source tree. The CLI chooses the
// working trees and validates their identity before and after these checks.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import vm from 'node:vm'
import { isProjectRelativeRoot } from '../.baselines/einzbern/dist/build/packages/core/src/gates-config.js'
import { gateRunIdShape } from '../.baselines/einzbern/dist/build/packages/core/src/gate-reuse.js'
import { pair } from './helper.mjs'
import { sha } from './signing/statement.mjs'

const root = resolve(import.meta.dirname, '..')
const text = file => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
const manifest = JSON.parse(text(join(root, 'package.json')))

function sources() {
  const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' }).split('\0').filter(Boolean)
  assert(paths.includes('package.json') && paths.includes('emx'), 'missing engine sources')
  for (const file of paths) {
    assert.equal(realpathSync(file), resolve(file), file)
    assert(lstatSync(file).isFile(), file)
  }
  return paths
}

export function checkFormat(file, source) {
  assert(!/\r|\uFEFF|[ \t]+$/mu.test(source), file)
  assert(source.endsWith('\n') && !source.endsWith('\n\n'), file)
  if (file.endsWith('.json')) assert(JSON.stringify(JSON.parse(source), null, 2) + '\n' === source, file)
}

function lint(files) {
  let modules = 0
  for (const file of files) {
    const source = text(file)
    assert(!/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(source), file)
    if (file.endsWith('.yml')) {
      assert(!source.includes('pull_request_target'), file)
      for (const line of source.split('\n').filter(line => /^\s*(?:- )?uses:/u.test(line)))
        assert.match(line, /uses:\s+[^@\s]+@[a-f0-9]{40}(?:\s+#.*)?$/u, file)
    }
    if (file !== 'emx' && !file.endsWith('.mjs')) continue
    // Parse without evaluating modules that start installers, services or jobs.
    const module = new vm.SourceTextModule(source, { identifier: file })
    for (const { specifier } of module.moduleRequests) {
      if (isBuiltin(specifier)) continue
      const path = resolve(dirname(file), specifier)
      assert(specifier.startsWith('.') && path.startsWith(root + sep) &&
        realpathSync(path) === path && lstatSync(path).isFile(), file + ': ' + specifier)
    }
    modules++
  }
  const python = files.filter(file => file.endsWith('.py'))
  assert(modules && python.length)
  execFileSync('python3', ['-I', '-B', '-S', '-c',
    'import ast, pathlib, sys\nfor path in sys.argv[1:]: ast.parse(pathlib.Path(path).read_bytes(), path)', ...python])
  return { modules, python: python.length }
}

async function build() {
  const { computeInstallTreeDigest } = await import('../.baselines/einzbern/dist/build/packages/core/src/install-tree-digest.js')
  const { bundleEntry } = await import('../.baselines/einzbern/scripts/lib/bundle.mjs')
  const { gatePipeline } = await import('./gate-pipeline.mjs')
  const { legacyAcceptance } = await import('./legacy-acceptance.mjs')
  const { buildDigest } = JSON.parse(text('upstream.json'))
  assert.equal((await computeInstallTreeDigest('.baselines/einzbern/dist/build')).sha256, buildDigest)
  const { code } = await bundleEntry(resolve('.baselines/einzbern/scripts/einzbern.mjs'))
  assert.equal(sha(code), '60bc2a9c27600a6ca4dfef08ed89a580ec01f2d479590bfa05c8593f1da8f929')
  const patched = legacyAcceptance(gatePipeline(code))
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: patched })
  return { buildDigest, gateBundleSha256: sha(patched) }
}

async function checkSiblings(files) {
  const { canonicalSiblingRoster, findReachingLines } = await import('../.baselines/einzbern/scripts/no-sibling-dependency-proof.mjs')
  const { siblings, helperIdentity } = canonicalSiblingRoster()
  // skill/mana-orchestrate is a local template. Its channel distribution
  // has a different repository name, including the Experimental suffix.
  const peers = [...siblings.filter(name => name !== helperIdentity), helperIdentity + '-experimental', manifest.name]
  const paths = files.filter(name => name === 'emx' || /\.(?:mjs|py|rb|c)$/u.test(name)).map(name => resolve(name))
  assert(paths.length)
  assert.deepEqual(findReachingLines({ repoRoot: root, files: paths, siblings: peers, strict: true }), [])
  return { files: paths.length, siblings: peers.length }
}

async function links(files) {
  const { inspectMarkdownLinks } = await import('../.baselines/einzbern/scripts/markdown-link-resolution.mjs')
  const markdown = files.filter(file => file.endsWith('.md'))
  assert(markdown.includes('distribution/README.md'))
  const engine = await inspectMarkdownLinks(root, markdown.filter(file => file !== 'distribution/README.md'))
  assert(engine.ok && engine.checked, JSON.stringify(engine))
  // The distribution template is published at the root of the rendered
  // helper. Resolve links there, including the generated engine-source.json.
  const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-links-'))
  try {
    const output = pair('render', temp.path)
    const helper = await inspectMarkdownLinks(temp.path, output.files.filter(file => file.endsWith('.md')))
    assert(helper.ok && helper.checked, JSON.stringify(helper))
    return { engine, helper }
  } finally {
    temp.remove()
  }
}

export function checkTestWiring(files, command, workflow) {
  assert.equal(command, 'node --test test/*.test.mjs')
  assert.match(workflow, /^ +npm test$/mu)
  const tests = files.filter(file => file.endsWith('.test.mjs') || (file.startsWith('test/') && file.endsWith('.mjs')))
  assert(tests.length)
  for (const file of tests) assert.match(file, /^test\/[^./][^/]*\.test\.mjs$/u, file)
  return { tests: tests.length }
}

export function helperInput({ runId, gates }) {
  assert.match(runId, gateRunIdShape)
  const matches = gates.filter(gate => gate.name === 'emx:helper-archive')
  assert.equal(matches.length, 1, 'one helper archive gate must precede distribution verification')
  const [gate] = matches
  assert(gate.ok === true && gate.truncated === false && !Object.hasOwn(gate, 'sourceRunId'))
  assert.deepEqual(gate.command, ['node', 'skill/mana-orchestrate/scripts/create-skill-archive.mjs', '--check'])
  const { directory, outputFile } = gate
  assert(isAbsolute(directory) && realpathSync(directory) === directory && directory !== root)
  assert(isProjectRelativeRoot(gate.root) && directory.endsWith(sep + gate.root.split('/').join(sep)))
  assert.equal(basename(dirname(outputFile)), runId)
  assert.equal(basename(outputFile), (gates.indexOf(gate) + 1) + '-emx_helper-archive.log')
  const stat = lstatSync(outputFile)
  assert(realpathSync(outputFile) === outputFile && stat.isFile() && stat.size === 65)
  const digest = text(outputFile)
  assert.match(digest, /^[0-9a-f]{64}\n$/u)
  return { directory, archiveSha256: digest.trim() }
}

async function check(task) {
  switch (task) {
    case 'format-check': {
      const files = sources()
      for (const file of files) checkFormat(file, text(file))
      return { files: files.length }
    }
    case 'lint': return lint(sources())
    case 'build': return build()
    case 'no-sibling-dependency': return checkSiblings(sources())
    case 'privacy': {
      const { inspectPrivacy } = await import('./experimental-gate-privacy.mjs')
      const result = inspectPrivacy(sources().map(file => [file, text(file)]))
      assert.deepEqual(result.findings, [])
      return result
    }
    case 'links': return links(sources())
    case 'test-wiring': return checkTestWiring(sources(), manifest.scripts.test, text('.github/workflows/ci.yml'))
    case 'archive': {
      const { pack } = await import('./pack-release.mjs')
      const temp = mkdtempDisposableSync(join(tmpdir(), 'emx-archive-'))
      try {
        const result = pack(temp.path)
        assert(result.ok && result.sha256 === sha(readFileSync(join(temp.path, result.file))))
        return result
      } finally {
        temp.remove()
      }
    }
    case 'helper-distribution': {
      const { directory, archiveSha256 } = helperInput(JSON.parse(process.env.EINZBERN_GATE_RUN_PRIOR))
      const result = pair('verify', directory)
      assert.equal(result.archiveSha256, archiveSha256)
      return { source: result.source, files: result.files.length, archiveSha256 }
    }
    case 'release': {
      // Keep model deployment, signing and publishing outside offline preflight.
      const result = JSON.parse(execFileSync(process.execPath, ['scripts/preflight.mjs'], {
        env: { ...process.env, EMX_PREFLIGHT_MODELS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      }))
      assert(result.reproducible && result.freshInstall && result.defaultTelemetry === false)
      assert(!result.signed && !result.published && !result.models.verifiedInstallation)
      return result
    }
    default: throw Error('unknown Experimental gate')
  }
}

if (import.meta.main) {
  const [task, ...extra] = process.argv.slice(2)
  assert(task && !extra.length, 'usage: experimental-gate.mjs CHECK')
  assert.equal(process.cwd(), root, 'run from the selected engine root')
  assert.equal(manifest.name, 'einzbern-experimental')
  assert.equal(process.versions.node, manifest.engines.node)
  const details = await check(task)
  console.log(JSON.stringify({ task, ...details }))
}
