import { parseArgs } from 'node:util'
import { bundleId, fixtures, predict } from '../runtime/antigravity.mjs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'
import { scoreFixtures } from './score.mjs'

async function main() {
  const { values } = parseArgs({ options: { run: { type: 'string' }, strict: { type: 'boolean' } } })
  const run = values.run ?? process.env.EMX_RUN
  requireValue(run, 'missing_run')
  const reports = {}
  for (const profile of ['R', 'W', 'W-int8', 'T']) {
    const slot = profile[0]
    const truth = await fixtures(run, slot)
    const results = await predict(run, truth, { int8W: profile === 'W-int8' })
    const report = scoreFixtures(truth, results, bundleId(slot))
    reports[profile] = report
    if (values.strict && report.summary.all.passed !== truth.length) process.exitCode = 1
  }
  console.log(JSON.stringify(reports, null, 2))
}

main().catch(error => {
  console.error(error instanceof ReplayError ? error.message : error.code ?? 'evaluation_failed')
  process.exitCode = 2
})
