// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recheckWait } from '../eval/advisory-wait.mjs'

test('peer, common writer tail and proof do not double count overlapping waits', () => {
  for (const commit of [0,3,7,12]) for (const end of [2,4,7]) {
    const v = recheckWait(end,[2,4,7],commit,13,16,16.25)
    assert.equal(v.peerMs,7-end)
    assert.equal(v.writerExcessMs,Math.max(0,commit-7))
    assert.equal(Object.values(v).reduce((a,b) => a+b),16.25-end)
  }
})
test('invalid or partial timestamps give no attribution', () => {
  for (const timings of [[1,[],1,2,3,4],[1,[1],null,2,3,4],[1,[1,4],2,3,4,5],[1,[1],1,2,4,3]])
    assert.throws(() => recheckWait(...timings), /invalid_recheck_clock/u)
})
