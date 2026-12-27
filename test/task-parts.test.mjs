// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { matrix, libraries } from '../eval/task-parts.mjs'

function fixture(split) {
  return readFileSync(new URL('../eval/task-parts-' + split + '.tsv', import.meta.url), 'utf8')
}

test('the composition grids have separate domains, object names and subjects', () => {
  const subjects = matrix(fixture('development'))
  const unseen = matrix(fixture('check'))
  const names = new Set([...subjects.values()].flatMap(x => x.topic))
  assert(![...unseen.values()].some(row => row.topic.some(v => names.has(v))))
  assert.throws(() => matrix(fixture('development').replace('object', 'action')))
  assert.throws(() => matrix(fixture('development').trim().split('\n').slice(0,-1).join('\n')))
})

test('substitution changes one component or splits them across two records', () => {
  const samples = [...libraries()]
  assert.equal(samples.length, 192)
  const frequencies = new Map()
  for (const { docs, probes, axis, domain } of samples) {
    assert.equal(new Set(probes).size, 4)
    assert.equal(new Set(docs).size, 2)
    assert(docs.every(d => probes.includes(d)))
    for (const q of probes) {
      assert.equal(Math.floor(q / 16), domain)
      const present = docs.includes(q)
      const key = [axis,q,present].join('/')
      frequencies.set(key, 1 + (frequencies.get(key) ?? 0))
      if (present) continue
      const count = f => docs.filter(d => f(d) === f(q)).length
      assert.equal(count(d => Math.trunc(d / 4)), { action:2, object:0, split:1 }[axis])
      assert.equal(count(d => d % 4), { action:0, object:2, split:1 }[axis])
    }
  }
  assert.equal(frequencies.size, 128 * 3 * 2)
  assert([...frequencies.values()].every(n => n === 1))
})
