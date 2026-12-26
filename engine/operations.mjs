import { snapshot, recheck, verifyReview } from './library.mjs'
import { opaque } from '../traces/store.mjs'
import { requireValue } from '../runtime/contract.mjs'

export async function readDelivered(library, history, ref, at) {
  const original = history[0].payload
  const head = history.find(item => item.kind === 'pack')?.payload.head
  const emitted = history.find(item => item.kind === 'emit')?.payload
  requireValue(original.source === 'engine' && original.project === opaque(library.projectId) &&
    emitted?.status === 'sent' && emitted.refs.includes(ref), 'not_delivered_here')
  const native = await library.native('EMX-R-scope-check', at)
  await verifyReview(library, native, at)
  requireValue(native.headEventHash === head, 'snapshot_changed')
  const response = await library.invoke('recall-read', ['--at', at, '--refs', ref], true)
  requireValue(response.workspaceId === library.workspaceId && response.headEventHash === head,
    'snapshot_changed')
  requireValue(response.reasonCode === 'RECALL_READ_READY' && response.records?.length === 1 &&
    response.records[0].ref === ref && response.records[0].ok === true, 'record_unavailable')
  return response
}

// A warmup is not a user decision or a labelled training example.
export async function prime(library, runtime, at) {
  const query = 'EMX-index-warmup'
  const native = await library.native(query, at)
  const data = await snapshot(library, native, at)
  const report = { coverage: data.coverage, head: data.head }
  for (const slot of ['R', 'W']) {
    const candidates = data.candidates.filter(c => c.status === 'valid' &&
      (slot === 'R' || c.kind === 'minutes' || (c.kind === 'card' && c.scope !== 'user')))
    const model = runtime.model(slot, 'lora', { scope: library.workspaceId + '/' + library.projectId })
    const { indexed, encoded, index_id, elapsed_ms } = await model.infer({
      trace_id: 'prime-' + slot, slot, candidates, input_text: query, as_of: at,
    })
    report[slot] = { indexed, encoded, index_id, elapsed_ms }
  }
  requireValue(!(await recheck(library, data, query, at)).changed, 'snapshot_changed')
  return report
}
