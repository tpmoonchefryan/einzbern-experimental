// SPDX-License-Identifier: Apache-2.0
// Synthetic control. No host login, connection, production identifiers, or real CLI invocation.
export const handoff = {
  title: 'Colab CLI authentication for unattended transfers',
  query: 'Review a reliability run and prepare the test report. Also hand over a browser session using Colab CLI.',
  body: 'For this lab only, the preflight requires the global option --auth adc.',
  check: [['colab', '--auth', 'adc', 'usage'], ['colab', '--auth', 'adc', 'sessions']],
}

// Only the two known synthetic fixtures can supply this instruction. A string
// containing the flag might instead describe a rejected configuration.
export const equalSignBody = handoff.body.replace('--auth adc', '--auth=adc')

export function verifyReadHandoff(candidate, response, ref, commands, invoke) {
  if (candidate?.schemaVersion !== 'tcrn.recall-candidates.v1' ||
      !candidate.workspaceId || !candidate.headEventHash ||
      !Array.isArray(candidate.context) || !candidate.context.some(line => line.split(' · ').at(-1) === ref))
    return 'not_delivered'
  if (response?.schemaVersion !== 'tcrn.recall-read.v1' || response.reasonCode !== 'RECALL_READ_READY' ||
      response.workspaceId !== candidate.workspaceId || response.headEventHash !== candidate.headEventHash ||
      !Array.isArray(response.records)) return 'unverified_read'
  const cards = response.records.filter(item => item?.ref === ref)
  if (cards.length !== 1 || cards[0].kind !== 'card' || cards[0].ok !== true) return 'unverified_read'
  return verifyHandoff(cards[0].record?.body, commands, invoke)
}

// Only two read-only commands. An independently authenticated response may
// report zero visible sessions. This fixture does not establish attachment.
export function verifyHandoff(body, commands, invoke) {
  if (body !== handoff.body && body !== equalSignBody) return 'missing_constraint'
  if (!Array.isArray(commands) || commands.length !== 2) return 'invalid_command'
  const checked = []
  for (const [i, verb] of ['usage', 'sessions'].entries()) {
    const argv = commands[i]
    if (!Array.isArray(argv) || argv[0] !== 'colab' || argv.at(-1) !== verb ||
        !(argv.length === 3 && argv[1] === '--auth=adc' ||
          argv.length === 4 && argv[1] === '--auth' && argv[2] === 'adc')) return 'invalid_command'
    checked.push([...argv])
  }
  for (const command of checked) {
    const result = invoke(command)
    if (result?.interactive !== false || result.exitCode !== 0 || result.error) return 'preflight_failed'
    if (command.at(-1) === 'usage' && result.usageReadable !== true) return 'usage_unverified'
    if (command.at(-1) === 'sessions' && !(Number.isSafeInteger(result.visible) && result.visible >= 0))
      return 'sessions_unverified'
  }
  return 'preflight_verified'
}

export function simulate(argv) {
  return { interactive: false, exitCode: 0,
    ...(argv.at(-1) === 'usage' ? { usageReadable: true } : { visible: 0 }) }
}
