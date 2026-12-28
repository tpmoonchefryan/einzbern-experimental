// SPDX-License-Identifier: Apache-2.0
import { relative, resolve } from 'node:path'

// The native Node runner reports a summary for each test file, then one
// aggregate. Check both so a missing, empty or skipped suite cannot pass.
export default async function * report(events) {
  const pending = new Set(process.argv.slice(1).map(file => resolve(file)))
  const files = pending.size
  const incomplete = []
  let total = 0
  let summary
  for await (const { type, data } of events) {
    if (type === 'test:fail') {
      yield JSON.stringify({ failed: data.name, message: data.details?.error?.message }) + '\n'
    }
    if (type !== 'test:summary') continue
    const { success, counts, file } = data
    const complete = success && counts.tests > 0 && counts.tests === counts.passed
    if (file) {
      if (!pending.delete(file) || !complete) incomplete.push(relative(process.cwd(), file))
      total += counts.tests
    } else {
      if (!complete) incomplete.push('aggregate')
      summary = counts
    }
  }
  for (const file of pending) incomplete.push(relative(process.cwd(), file))
  if (!files || summary?.tests !== total) incomplete.push('missing or inconsistent totals')
  if (incomplete.length) process.exitCode = 1
  yield JSON.stringify({ files, ...summary, incomplete }) + '\n'
}
