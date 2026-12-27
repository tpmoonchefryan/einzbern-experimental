// SPDX-License-Identifier: Apache-2.0
// All times come from the same parent process monotonic clock. Concurrent
// writers overlap the first wave; charge only their excess over the last peer.
export function recheckWait(finished, completions, committed, joined, proved, entered) {
  const last = Math.max(...completions)
  const ready = Math.max(last, committed)
  if (!completions.includes(finished) ||
      ![...completions, committed, joined, proved, entered].every(Number.isFinite) ||
      ready > joined || joined > proved || proved > entered) throw new Error('invalid_recheck_clock')
  return { peerMs:last-finished, writerExcessMs:ready-last, joinMs:joined-ready,
    proofMs:proved-joined, dispatchMs:entered-proved }
}
