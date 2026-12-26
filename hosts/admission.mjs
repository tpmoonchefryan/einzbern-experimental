// SPDX-License-Identifier: Apache-2.0
// Short requests and publications compete for the same Unix socket. A burst
// of normal drafts should not displace a large, verified index publication.
// Bound retained input across all connections as well as per frame.
const frame = 32 * 1024 * 1024
export function admission({ clients = 64, limit = frame, total = 24 * frame } = {}) {
  let active = 0, buffered = 0
  return function accept() {
    if (active >= clients) return
    active++
    let size = 0, closed = false
    return {
      extend(n) {
        if (closed || !Number.isSafeInteger(n) || n < 0 || size + n > limit || buffered + n > total) return false
        size += n
        buffered += n
        return true
      },
      release() {
        if (!closed) {
          closed = true
          active--
          buffered -= size
        }
      },
    }
  }
}
