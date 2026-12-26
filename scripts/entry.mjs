#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copied to scripts/einzbern.mjs inside a versioned package. The device launcher
// still resolves engine/current. Only the two read-only draft commands can take
// this path. Disabled devices and unsupported runtimes keep the full CLI reply.
const args = process.argv.slice(2)
async function draftEligible() {
  if (args.length !== 2 || args[0] !== 'emx-advise' || !['minutes', 'card'].includes(args[1])) return false
  const { meetsNodeFloor } = await import('../emx/.baselines/einzbern/dist/build/packages/core/src/node-floor.js')
  if (!meetsNodeFloor(process.versions.node)) return false
  const { userDisabled } = await import('../emx/.baselines/einzbern/dist/build/packages/core/src/device-home.js')
  return !userDisabled()
}
if (await draftEligible().catch(() => false)) {
  try {
    const { manual } = await import('../emx/hosts/bridge.mjs')
    process.stdout.write(JSON.stringify(await manual(args)) + '\n')
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok:false, reasonCode:'CLI_INTERNAL_ERROR', error:String(error.message) }) + '\n')
    process.exitCode = 1
  }
} else {
  await import('./einzbern-core.mjs')
}
