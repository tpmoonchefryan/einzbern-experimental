import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { bundleId, fixtures, predict } from '../runtime/antigravity.mjs'
import { ReplayError, parseLines, requireValue } from '../runtime/contract.mjs'
import { replay } from '../policies/replay.mjs'

async function requests(values, run) {
  if (values.fixtures === undefined) {
    const input = values.input ?? new URL('../examples/recall.ndjson', import.meta.url)
    return parseLines(readFileSync(input, 'utf8'))
  }
  requireValue(!values.input && ['R', 'W', 'T'].includes(values.fixtures), 'invalid_fixture_selection')
  requireValue(run, 'missing_run')
  const rows = await fixtures(run, values.fixtures)
  // Only the pinned, public test cases may use this empty synthetic governance envelope.
  return rows.map(row => ({
    ...row, guard: { review: 'fixture-cleared', snapshot: '20261223T222914Z', mandatory: [] },
  }))
}

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string', default: 'rules' },
    budget: { type: 'string', default: '1600' },
    input: { type: 'string' },
    fixtures: { type: 'string' },
    run: { type: 'string' },
  } })
  requireValue(/^\d+$/u.test(values.budget) && Number.isSafeInteger(Number(values.budget)), 'invalid_budget')
  const run = values.run ?? process.env.EMX_RUN
  const rows = await requests(values, run)
  requireValue(new Set(rows.map(row => row?.trace_id)).size === rows.length, 'duplicate_request')
  for (const row of rows) {
    const model = run && ['R', 'W', 'T'].includes(row?.slot) ? {
      bundle_id: bundleId(row.slot),
      infer: async request => (await predict(run, [request]))[0],
    } : undefined
    const output = await replay(row, { mode: values.mode, budget: Number(values.budget), model })
    console.log(JSON.stringify(output))
  }
}

main().catch(error => {
  console.error(error instanceof ReplayError ? error.message : error.code ?? 'replay_failed')
  process.exitCode = 1
})
