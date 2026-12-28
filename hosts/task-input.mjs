// SPDX-License-Identifier: Apache-2.0
import { readSync } from 'node:fs'
import { ReplayError, requireValue } from '../runtime/contract.mjs'

// Task events belong on stdin only. Bound the allocation before parsing, and
// never echo a JSON parser error with an excerpt of a private conversation.
export function readTaskInput(fd = 0) {
  const buffer = Buffer.alloc(64 * 1024 + 1)
  let length = 0
  for (;;) {
    const count = readSync(fd, buffer, length, buffer.length - length)
    if (count === 0) break
    length += count
    requireValue(length < buffer.length, 'task_input_too_large')
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)))
  } catch {
    throw new ReplayError('invalid_task_input')
  }
}
