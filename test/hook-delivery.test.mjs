// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { delivery } from '../traces/delivery.mjs'
import { setTelemetry } from '../traces/consent.mjs'
import { Journal } from '../traces/store.mjs'

test('a hook emits no delivery on rendering failure or when nonempty lines are withheld', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-hook-fail-'))
  t.after(() => dir.remove())
  setTelemetry(dir.path, true)
  const debug = []
  for (const result of [undefined, null, '', false, new Error('private failure')]) {
    const receipt = delivery(dir.path, 'codex', item => debug.push(item))
    const render = () => receipt.hook(['secret'], async () => {
      if (result instanceof Error) throw result
      return result
    })
    if (result instanceof Error) await assert.rejects(render(), e => e === result)
    else assert.equal(await render(), result)
    await receipt.finish([])
  }
  assert.equal(debug.length, 5)
  for (const item of debug) {
    assert.equal(item.stage, 'delivery')
    assert.equal(item.reason, 'recall_failed')
    assert(!('deliveredCount' in item))
    assert.doesNotMatch(JSON.stringify(item), /private|secret/u)
  }
  assert(!existsSync(join(dir.path, 'events.sqlite')))
})

test('hook payload counts exclude reminder lines and distinguish CLI writes and legacy records', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'emx-hook-detail-'))
  t.after(() => dir.remove())
  const items = []
  const start = (host='codex') => delivery(dir.path, host, event => items.push(event))
  const text = '实测'
  const output = JSON.stringify({ hookSpecificOutput:{ additionalContext:text+'\nreminder' } })
  assert.equal(await start().hook([text], () => output), output)
  assert(!existsSync(join(dir.path, 'events.sqlite')))
  setTelemetry(dir.path, true)
  const cancelled = start()
  assert.equal(await cancelled.hook([text], async () => {
    setTelemetry(dir.path, false)
    setTelemetry(dir.path, true)
    return output
  }), output)
  assert(!existsSync(join(dir.path, 'events.sqlite')))
  items.length = 0
  const sent = start()
  assert.equal(await sent.hook([text], async () => {
    assert(!items.length)
    return output
  }), output)
  await sent.finish([])
  assert.equal(await start().hook([], () => null), null)
  assert.equal(await start('antigravity').hook([], () => '{}\n'), '{}\n')
  await start('cli').finish([], 1, true)
  assert.deepEqual(items.map(r => [r.deliveryPoint, r.deliveredBytes]), [
    ['hook_result', 6], ['hook_result', 0], ['hook_result', 0], ['cli_write', 0],
  ])
  const journal = new Journal(dir.path)
  try {
    journal.recordDelivery({ deliveredCount:2, deliveredBytes:31, empty:false })
    const summary = journal.review()
    assert.deepEqual(summary.delivered, { requests:5, empty:3, entries:3, bytes:37 })
    assert.deepEqual(summary.deliveryDetail, { cliWrite:1, hookResult:3, unknown:1, withheld:1 })
    const rows = journal.db.prepare("SELECT payload FROM events WHERE kind='delivery'").all()
    assert.equal(rows.length, 5)
    assert.doesNotMatch(JSON.stringify(rows), /实测|reminder|additionalContext/u)
  } finally { journal.close() }
})
