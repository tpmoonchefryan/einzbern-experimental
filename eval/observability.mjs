import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { replay } from '../policies/replay.mjs'
import { Journal } from '../traces/store.mjs'

const sample = JSON.parse(readFileSync(new URL('../examples/recall.ndjson', import.meta.url), 'utf8'))
const scratch = mkdtempDisposableSync(join(tmpdir(), 'emx-observe-'))
const times = { enabled: [], disabled: [] }
const journal = new Journal(scratch.path)
try {
  const outputBytes = {}
  for (const budget of [1600, 8000]) {
    const baseline = await replay(sample, { budget })
    outputBytes[budget] = baseline.result.bytes
    for (let i = 0; i < 30; i++) {
      for (const mode of i % 2 ? ['enabled', 'disabled'] : ['disabled', 'enabled']) {
        const start = performance.now()
        const output = await replay({ ...sample, trace_id: 'trial-' + budget + '-' + i }, { budget })
        if (mode === 'enabled') {
          journal.enqueue(output)
          journal.flush()
        }
        times[mode].push(performance.now() - start)
        assert.deepEqual(output.result, baseline.result)
        assert.deepEqual(output.mandatory, baseline.mandatory)
      }
    }
  }
  assert.equal(journal.dropped, 0)
  assert.equal(journal.review().traces, 60)
  function stats(list) {
    const values = list.sort((a, b) => a - b)
    return { n: list.length, p50_ms: values[29], p95_ms: values[56] }
  }
  console.log(JSON.stringify({ enabled: stats(times.enabled), disabled: stats(times.disabled),
    output_bytes: outputBytes, disk_bytes: statSync(join(scratch.path, 'events.sqlite')).size }))
} finally {
  journal.close()
  scratch.remove()
}
