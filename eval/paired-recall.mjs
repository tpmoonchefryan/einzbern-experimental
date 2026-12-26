// SPDX-License-Identifier: Apache-2.0
// node eval/paired-recall.mjs <engine root> <verified model.json> <development|evaluation|neighbors|validation>
// Reports engine packing only. Host delivery and actual use need independent observations.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [src, cfg, split] = process.argv.slice(2)
assert(['development', 'evaluation', 'neighbors', 'validation'].includes(split))
const load = path => import(pathToFileURL(resolve(src, path)))
const { prepare } = await load('engine/generation.mjs')
const { decide } = await load('policies/resident.mjs')
const { Resident } = await load('runtime/resident.mjs')
const { run, python } = JSON.parse(readFileSync(cfg))
const model = new Resident(run, { python, timeoutMs: 180000 })
const rows = readFileSync(join(import.meta.dirname, 'paired-' + split + '.tsv'), 'utf8')
  .trim().split('\n').map(x => x.split('\t'))
assert.equal(rows.length, split === 'development' ? 24 : 32)
assert(rows.every(x => x.length === 6 && x.every(Boolean)))
const log = []
const code = (i, k) => ((i + 1) * 20 + k).toString(16).padStart(24, '0')

async function evaluate(dir, doc, row) {
  const en = Number(dir === 'zh-en')
  const key = 'SYN-ART-' + String(doc + 101), topic = row[en]
  const title = en ? 'Review the policy for ' + topic : '复核当前流程要求' + topic
  const cardTitle = row[en + 4] + ' [' + key + ']'
  const now = 'minutes:' + code(doc, 1) + '#D1', obsolete = 'minutes:' + code(doc, 2) + '#D1'
  const ref = 'work:' + code(doc, 3), card = 'knowledge:' + code(doc, 5)
  const pool = [
    { kind: 'work', ref, recordKind: 'Initiative', key,
      decidedIn: [obsolete.split('#')[0]], title, text: title, state: 'planned' },
    { kind: 'minutes', ref: obsolete, recordKind: 'Minutes', status: 'obsolete',
      successor: now, key: 'OLD-' + key, title: 'Rejected', text: topic },
    { kind: 'minutes', ref: now, recordKind: 'Minutes', title: topic, key: 'NOW-' + key,
      text: en ? 'The current agreement covers ' + topic + '. Use the reviewed version dated May.'
        : topic + '已经通过讨论，按五月验收的版本执行。' },
    { kind: 'minutes', ref: 'minutes:' + code(doc, 4) + '#D1', recordKind: 'Minutes', title: 'Timing',
      key: 'MOVE-' + key, text: en ? 'Provide two days notice before a change in the calendar.' : '会议日历如有变化须提前两天通知参会者。' },
    { kind: 'card', scope: 'project', ref: card, key: 'MEMO-' + key, title: cardTitle,
      text: cardTitle + '\n' + (en ? 'Check the checklist signed by the coordinator.' : '请使用负责人签字确认的复核清单。') },
  ].map(x => ({ revision: '1', status: 'valid', ...x }))
  const g = prepare({ pool, workspaceId: 'synthetic', projectId: 'p-' + dir + '-' + doc,
    header: { headEventHash: 'sandbox', perPromptBytes: 1600 } }, () => true)
  for (const [q, prompts] of rows.entries()) for (const shift of [0, 2]) {
    const base = prompts[1 - en + shift]
    const query = shift ? base : en ? '此前关于' + base + '都有哪些决定' : 'What was decided about ' + base + '?'
    const { response, result, trace } = await decide(g, model,
      { slot: 'R', query, at: new Date().toISOString(), limit: 8 })
    const { refs, bytes } = result
    assert.equal(response.context.length, refs.length)
    assert.equal(Buffer.byteLength(response.context.join('\n')), bytes)
    assert(bytes <= 1600)
    assert(!refs.includes(obsolete))
    assert(!refs.includes(ref) || refs.includes(now))
    assert(refs.every(r => g.hits.has(r)))
    assert(!trace.mandatory.length)
    log.push({ dir, doc, q, style: shift ? 'paraphrase' : 'topic', target: q === doc, adjacent: (q ^ 1) === doc,
      n: refs.length, current: refs.includes(now), work: refs.includes(ref), card: refs.includes(card),
      bytes, chosen: trace.model.selection, indexed: g.eligible.length, selected: trace.model.selected.length,
      unrelated: refs.filter(r => r !== ref && r !== now && r !== card).length,
      reviewed: trace.model.cross_language?.length ?? 0 })
  }
}
try {
  for (const dir of ['zh-en', 'en-zh']) for (const [doc, row] of rows.entries()) await evaluate(dir, doc, row)
  assert.equal(log.length, 4 * rows.length ** 2)
  console.log(JSON.stringify(log))
} finally { model.close() }
