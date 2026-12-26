// SPDX-License-Identifier: Apache-2.0
// Run the actual R worker + policy + engine packing with synthetic, in-memory projections.
// node eval/bilingual-live.mjs <emx directory> <verified model.json> <synthetic.json> [plain|links|cards]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [base, config, fixture, suite = 'plain'] = process.argv.slice(2)
const load = module => import(pathToFileURL(resolve(base, module)))
const { prepare } = await load('engine/generation.mjs')
const { decide } = await load('policies/resident.mjs')
const { Resident } = await load('runtime/resident.mjs')
const { run, python } = JSON.parse(readFileSync(config))
const { corpus, examples } = JSON.parse(readFileSync(fixture))
const reader = new Resident(run, { python, timeoutMs: 180000 })
const rows = []
const ref = i => 'work:' + (1 + i).toString(16).padStart(24, '0')
assert(['plain', 'links', 'cards'].includes(suite))
const clause = (i, old = false) => 'minutes:' + (1 + i + (old ? 10000 : 0)).toString(16).padStart(24, '0') + '#D1'
function linked(work, i) {
  const minutes = { ...work, kind: 'minutes', recordKind: 'Minutes', key: 'SYN-DEC-' + i, ref: clause(i),
    text: work.title + (/[一-龥]/u.test(work.text) ? '的当前决定' : ' under the current decision') }
  const graph = [{ ...work, decidedIn: [clause(i, true).split('#')[0]] }, minutes,
    { ...minutes, ref: clause(i, true), key: 'SYN-OLD-' + i, status: 'obsolete', successor: clause(i) }]
  if (suite === 'cards') {
    const title = work.title + ' [' + work.key + ']'
    graph.push({ kind: 'card', scope: 'project', ref: 'knowledge:' + i, key: 'SYN-KB-' + i,
      revision: '1', title, text: title + '\n' + work.text, status: 'valid' })
  }
  return graph
}
async function evaluate(direction, size, regime, omit) {
  const lang = regime === 'monolingual' ? direction === 'zh-en' ? 'en-zh' : 'zh-en' : direction
  const other = direction === 'zh-en' ? 'en-zh' : 'zh-en'
  const mixed = regime.startsWith('mixed') || regime === 'same-absent'
  const absent = regime.endsWith('absent')
  const pool = corpus[lang].slice(0, size)
    .map((text, i) => {
      const group = Math.floor(i / 32)
      const same = regime === 'mixed-absent' ? group === (omit + 1) % 3 : group !== omit
      return mixed && same ? corpus[other][i] : text
    })
    .map((text, i) => ({
      ref: ref(i), kind: 'work', recordKind: 'Initiative', key: 'SYN-CASE-' + i,
      revision: '1', state: 'planned', status: 'valid', title: text, text,
    })).flatMap((work, i) => absent && Math.floor(i / 32) === omit ? []
      : suite === 'plain' ? [work] : linked(work, i))
  const g = prepare({ pool, header: { perPromptBytes: 1600, headEventHash: 'synthetic' },
    workspaceId: 'synthetic', projectId: lang }, () => true)
  for (const [tag, topic, variant, query] of examples) {
    if (tag !== direction || (omit != null && Math.floor(topic / 32) !== omit)) continue
    const start = performance.now()
    const { response, trace, result } = await decide(g, reader,
      { slot: 'R', query, at: new Date().toISOString(), limit: 8 })
    const ms = Math.round((performance.now() - start) * 100) / 100
    assert.equal(result.refs.length, response.context.length)
    assert.equal(result.bytes, Buffer.byteLength(response.context.join('\n')))
    assert(result.bytes <= g.header.perPromptBytes)
    assert(!trace.mandatory.length && result.refs.every(r => g.hits.has(r)))
    if (suite !== 'plain') {
      for (const r of result.refs.filter(id => id.startsWith('work:'))) {
        assert(result.refs.includes(clause(parseInt(r.slice(5), 16) - 1)))
      }
    }
    rows.push({ direction, size, pool: pool.length, regime, topic, variant, delivered: result.refs.length,
      decision: result.refs.includes(clause(topic)), card: result.refs.includes('knowledge:' + topic),
      bytes: result.bytes, hit: result.refs.includes(ref(topic)), top: result.refs[0] === ref(topic),
      selection: trace.model.selection, ms })
  }
  console.error(direction, size, regime, omit, rows.length)
}

try {
  for (const direction of ['zh-en', 'en-zh']) {
    if (suite !== 'plain') {
      await evaluate(direction, 96, 'linked', null)
      const regimes = suite === 'cards' ? ['linked-absent'] : ['linked-absent', 'mixed', 'mixed-absent', 'same-absent']
      for (const regime of regimes) {
        for (let omit = 0; omit < 3; omit++) await evaluate(direction, 96, regime, omit)
      }
      continue
    }
    for (const size of [96, 1632]) {
      await evaluate(direction, size, 'cross', null)
      for (let omit = 0; omit < 3; omit++) await evaluate(direction, size, 'absent', omit)
    }
    await evaluate(direction, 96, 'monolingual', null)
  }
  console.log(JSON.stringify({ count: rows.length, rows }))
} finally {
  reader.close()
}
