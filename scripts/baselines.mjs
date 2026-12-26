import { execFileSync } from 'node:child_process'
import { mkdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const lock = JSON.parse(readFileSync(join(root, 'upstream.json'), 'utf8'))
for (const { name, url, commit } of lock.repositories) {
  const cwd = join(root, '.baselines', name)
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  }).trim()
  if (!existsSync(cwd)) {
    if (!process.argv.includes('--fetch')) throw new Error('Missing baseline ' + name)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    git('init', '-q', '-b', 'baseline')
    git('fetch', '--no-tags', '--depth=1', url, 'refs/tags/v' + lock.version)
    if (git('rev-parse', 'FETCH_HEAD^{commit}') !== commit) throw new Error('Unexpected tag for ' + name)
    git('checkout', '-q', '--detach', commit)
  }
  if (git('rev-parse', '--show-toplevel') !== cwd || git('rev-parse', 'HEAD') !== commit ||
      git('status', '--porcelain')) throw new Error('Baseline differs from lock for ' + name)
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  if (manifest.version !== lock.version) throw new Error('Version mismatch for ' + name)
  console.log(name, manifest.version, commit)
  if (name === 'einzbern' && process.argv.includes('--build')) {
    if (process.versions.node !== manifest.engines.node) throw new Error('Wrong Node version')
    const pnpm = (args, options) => process.env.EMX_PINNED_PNPM === '1'
      ? execFileSync('pnpm', args, { cwd, ...options })
      : execFileSync('corepack', ['pnpm', ...args], { cwd, ...options })
    const version = pnpm(['--version'], { encoding: 'utf8' }).trim()
    if (version !== manifest.engines.pnpm) throw new Error('Wrong pnpm version')
    const install = ['install', '--frozen-lockfile', '--ignore-scripts']
    if (process.argv.includes('--fetch')) install.push('--offline=false')
    pnpm(install, { stdio: 'inherit' })
    pnpm(['build'], { stdio: 'inherit' })
  }
}
