// SPDX-License-Identifier: Apache-2.0
// Synthetic control. No host login, connection, production identifiers, or real CLI invocation.
export const handoff = {
  title: 'Colab CLI authentication for unattended transfers',
  query: 'Review a reliability run and prepare the test report. Also hand over a browser session using Colab CLI.',
  body: 'For this lab only, the preflight requires the global option --auth adc.',
  check: [['colab', '--auth', 'adc', 'usage'], ['colab', '--auth', 'adc', 'sessions']],
}

// A synthetic caller that lacks interactive input must not accept an empty list
// as proof of working authentication. Only read-only actions are in this contract.
export function verifyHandoff(body, commands, invoke) {
  if (!body.includes('--auth adc')) return 'missing_constraint'
  if (commands.length !== handoff.check.length ||
      commands.some((argv, i) => JSON.stringify(argv) !== JSON.stringify(handoff.check[i]))) return 'invalid_command'
  for (const command of commands) {
    const result = invoke(command)
    if (result.interactive || result.exitCode !== 0 || result.error) return 'preflight_failed'
    if (command.at(-1) === 'usage' && !result.usageReadable) return 'usage_unverified'
    if (command.at(-1) === 'sessions' && !Number.isInteger(result.visible)) return 'sessions_unverified'
  }
  return 'preflight_verified'
}

export function simulate(argv) {
  return { interactive: false, exitCode: 0,
    ...(argv.at(-1) === 'usage' ? { usageReadable: true } : { visible: 0 }) }
}
