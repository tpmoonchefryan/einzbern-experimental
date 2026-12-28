#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copied to scripts/einzbern.mjs inside a versioned package. The device
// launcher still resolves engine/current. Disabled devices and unsupported
// runtimes keep the full CLI reply.
const args = process.argv.slice(2)
const runCore = () => import('./einzbern-core.mjs')
const query = ['current-query', 'variable-query', 'work-query'].includes(args[0])
async function eligible() {
  const draft = args.length === 2 && args[0] === 'emx-advise' && ['minutes', 'card'].includes(args[1])
  if (!query && !draft && args[0] !== 'recall-read') return false
  const { meetsNodeFloor } = await import('../emx/.baselines/einzbern/dist/build/packages/core/src/node-floor.js')
  if (!meetsNodeFloor(process.versions.node)) return false
  const { userDisabled } = await import('../emx/.baselines/einzbern/dist/build/packages/core/src/device-home.js')
  return !userDisabled()
}
if (await eligible().catch(() => false)) {
  try {
    if (query) {
      // Keep optional queries off the recall path and all writes on the governed CLI.
      const { runQuery } = await import('../emx/engine/query-entry.mjs')
      await runQuery(args)
    } else if (args[0] === 'recall-read') {
      const guards = await import('./reference-guards.mjs')
      const { dispatchReference } = await import('../emx/hosts/reference-entry.mjs')
      await dispatchReference(args, guards, runCore, value => process.stdout.write(value))
    } else {
      const { manual } = await import('../emx/hosts/bridge.mjs')
      process.stdout.write(JSON.stringify(await manual(args)) + '\n')
    }
  } catch (error) {
    const reasonCode = (query || args[0] === 'recall-read') && error?.reasonCode || 'CLI_INTERNAL_ERROR'
    process.stderr.write(JSON.stringify({ ok:false, reasonCode, error:String(error.message) }) + '\n')
    process.exitCode = 1
  }
} else {
  await runCore()
}
