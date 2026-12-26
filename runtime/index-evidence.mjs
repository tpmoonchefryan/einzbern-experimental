// SPDX-License-Identifier: Apache-2.0
// Never send model inputs, OS errors, library paths or SQLite strings through
// a service diagnostic. Stage describes the failed operation, not its cause.
export const indexKeys = Object.freeze(['R', 'minutes', 'card'])
export const indexFailures = Object.freeze(['index_busy', 'index_storage', 'index_corrupt',
  'worker_failure', 'runtime_io_error', 'runtime_unavailable', 'inference_timeout', 'snapshot_changed'])
const stages = new Set(['model', 'ranking', 'index_open', 'index_read', 'index_write',
  'index_encode', 'index_repair', 'process', 'generation'])
export function indexStage(value) {
  return stages.has(value) ? value : 'unknown'
}
export function indexCause(value) {
  return indexFailures.includes(value) ? value : 'index_failed'
}
