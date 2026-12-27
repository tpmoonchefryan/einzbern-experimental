// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const token = () => randomBytes(12).toString('hex')
const id = kind => kind + ':' + token()
export const dataChecks = ['AC-FACTS', 'AC-MODEL', 'AC-EVAL']

function checkout(projectPath, repository, label) {
  mkdirSync(projectPath)
  const git = (...args) => execFileSync('git', args, {
    cwd: projectPath, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: projectPath, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
  git('init', '-q', '-b', 'candidate')
  git('remote', 'add', 'origin', 'https://' + repository + '.git')
  writeFileSync(join(projectPath, 'sample.json'), JSON.stringify({ label, shard: token() }))
  git('add', 'sample.json')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-q', '-m', 'fixture')
  return git('rev-parse', 'HEAD')
}

function synthetic(kind, roots) {
  const names = kind === 'stable' ? Array.from({ length: 15 }, (_, i) => i ? 'check:' + i : 'engine:test')
    : kind === 'experimental' ? ['engine:test', 'helper:test'] : dataChecks
  return names.map((name, i) => ({
    name, order: i + 1, enabled: true, required: true, releaseOnly: i >= 11,
    root: roots[i % roots.length], covers: i ? ['**'] : ['never/**'],
    command: ['node', '-e', 'process.exit(require("./sample.json").label === process.argv[1] ? 0 : 1)', kind, name],
  }))
}

// Only the chosen scope exists on disk. The other two have the same owner and
// involved project. A sealed legacy map is for planning only, never execution.
export function gateFixture(t, kind, { gateMap } = {}) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'gate-compat-'))
  t.after(() => scratch.remove())
  const projectRoot = realpathSync(scratch.path)
  const deviceHome = join(projectRoot, 'device')
  const libraryId = id('workspace'), projectId = id('project')
  const targets = [{ libraryId, projectId: id('project') }]
  const input = { libraryId, projectId, work: [], scopes: [], minutes: [], candidates: [], workIds: [] }
  const paths = []
  let scope
  for (const label of ['stable', 'experimental', 'data']) {
    const anchorId = id('work'), story = id('work'), epic = id('work'), source = id('minutes')
    for (const [key, type, parentId] of [[anchorId, 'Initiative', null], [epic, 'Epic', anchorId], [story, 'Story', epic]])
      input.work.push({ id: key, kind: type, projectId, parentId, extensions: {}, tombstone: false,
        involvedProjects: { state: 'selected', targets } })
    input.minutes.push({ id: source, projectId, linkedWorkIds: [anchorId], decisions: [{ number: 1, text: label }] })
    const gates = label === 'stable' && gateMap ? structuredClone(gateMap.nativeDeclarationsBeforeByOrder)
      : synthetic(label, label === 'data' ? [token()] : [token(), token()])
    const roots = [...new Set(gates.map(g => g.root))].map(root => {
      if (!/^[a-z0-9-]+$/u.test(root)) throw new Error('Unsafe fixture root')
      const repository = 'example.org/synthetic/' + token()
      let head = '0'.repeat(40)
      if (label === kind) {
        const projectPath = join(projectRoot, root)
        head = checkout(projectPath, repository, label)
        input.candidates.push({ repository, projectPath })
        paths.push(projectPath)
      }
      return { root, repository, head, branch: 'refs/heads/candidate' }
    })
    const row = { id: token(), projectId, anchorId, sourceRef: source + '#D1', targets, gates, roots, default: label === 'stable' }
    input.scopes.push(row)
    if (label === kind) {
      input.workIds.push(story)
      scope = row
    }
  }
  if (!scope) throw new Error('Unknown fixture kind')
  return { input, scope, paths, projectRoot, deviceHome }
}
