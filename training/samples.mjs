import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { modelInput, requireValue } from '../runtime/contract.mjs'

const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function projection(row) {
  const { slot, input_text, as_of, candidates, event_features } = modelInput(row)
  const clean = candidates.map((c, i) => ({ ...c, title: row.candidates[i].title, key: row.candidates[i].key }))
  return { slot, input_text, as_of, candidates: clean, event_features,
    guard: { review: row.guard.review, snapshot: row.guard.snapshot, mandatory: row.guard.mandatory.map(
      ({ ref, revision }) => ({ ref, revision })) } }
}

export function fingerprint(row) {
  return signature(projection(row))
}

export function storeSample(directory, row, traceId, task) {
  const data = projection(row)
  requireValue(data.guard.review === 'fixture-cleared' && task, 'unapproved_sample')
  const content = JSON.stringify(data)
  const sensitive = /(?:[\w.-]+@[\w.-]+\.[a-z]{2,}|\/(?:Users|home|private|Volumes)\/|[a-z]:\\\\|-----BEGIN|\b(?:bearer|password|authorization|api[_-]?key|token)\s*[=: ]|\b(?:sk-|ghp_|github_pat_)[\w-]{8,})/iu
  requireValue(!sensitive.test(content) && Buffer.byteLength(content) <= 256000, 'sensitive_or_large_sample')
  const id = signature(traceId)
  const folder = join(directory, 'samples')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, id + '.json'), JSON.stringify({
    schema: 'emx.sample.v1', trace_id: traceId, task: signature(task), fingerprint: signature(data), ...data,
  }), { mode: 0o600, flag: 'wx' })
}

export function loadSample(directory, traceId) {
  requireValue(traceId, 'missing_trace_id')
  const row = JSON.parse(readFileSync(join(directory, 'samples', signature(traceId) + '.json'), 'utf8'))
  requireValue(row.trace_id === traceId && row.fingerprint === fingerprint(row), 'snapshot_mismatch')
  return row
}

// Split by task family before exporting. Explicitly reviewed labels stay separate from inference.
export function reviewedExample(row, history, label, ref) {
  requireValue(history[0].trace_id === row.trace_id && history[0].payload.fingerprint === fingerprint(row),
    'snapshot_mismatch')
  requireValue(history.some(e => e.kind === 'feedback' && e.payload.label === label && e.payload.ref === ref) &&
    label !== 'review', 'unreviewed_label')
  if (ref) requireValue(row.candidates.some(c => c.ref === ref), 'outside_observed_pool')
  const split = parseInt(row.task.slice(0, 8), 16) % 10
  return {
    schema: 'emx.reviewed.v1', split: split < 8 ? 'train' : split === 8 ? 'development' : 'holdout',
    family: row.task, sample_id: row.fingerprint, trace_id: row.trace_id,
    request: modelInput(row), label: { kind: label, ref, source: 'reviewed_feedback' },
  }
}
