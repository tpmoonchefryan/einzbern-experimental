// SPDX-License-Identifier: Apache-2.0
// Synthetic work + summary, successor chain, ancillary decision and project
// card. The evaluator receives no model scores, prompts or production data
// from a live experiment. No ranking labels are sent to decide().
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [src, cfg, split, test = 'full'] = process.argv.slice(2)
assert(['development', 'validation', 'application'].includes(split))
assert(['full', 'competition', 'without-card', 'unlinked', 'without-summary'].includes(test))
const load = path => import(pathToFileURL(resolve(src, path)))
const { prepare } = await load('engine/generation.mjs')
const { assemble } = await load('engine/library.mjs')
const { decide } = await load('policies/resident.mjs')
const { Resident } = await load('runtime/resident.mjs')
const { run, python } = JSON.parse(readFileSync(cfg))
const model = new Resident(run, { python, timeoutMs: 180000 })
const digest = value => createHash('sha256').update(value).digest('hex')
const source = readFileSync(join(import.meta.dirname, 'operational-' + split + '.tsv'), 'utf8')
const fixture = digest(source)
const rows = source.trim().split('\n').map(x => x.split('\t'))
assert.equal(rows.length, 32)
assert(rows.every(x => x.length === 8 && x.every(Boolean)))
for (let i = 0; i < 8; i++) assert.equal(new Set(rows.map(x => x[i])).size, rows.length)

const code = (i, k) => ((i + 1) * 20 + k).toString(16).padStart(24, '0')
const log = []
function make(i, en, projectId) {
  const s = rows[i], topic = s[en], paraphrase = s[en + 2], subject = s[en + 4]
  const id = n => 'minutes:' + code(i, n), now = id(1) + '#D1', old = id(2) + '#D1'
  const key = 'LAB-WORK-' + (500 + i), ref = 'work:' + code(i, 3), card = 'knowledge:' + code(i, 5)
  const minutes = [
    { id: id(2), title: 'Previous', decisions: [{ number: 1, text: topic, status: 'obsolete',
      supersededBy: { decision: now } }] },
    { id: id(1), title: en ? 'Approved procedure' : '已确认流程', decisions: [{ number: 1, status: 'valid',
      text: (en ? 'The agreed process for ' + paraphrase + ' uses form ' : paraphrase + '应使用表格') + 'F' + (70 + i) }] },
    { id: id(4), title: en ? 'Archive' : '归档', decisions: [{ number: 1, status: 'valid',
      text: en ? 'File the review record within five working days.' : '审核记录应在五个工作日内归档。' }] },
  ]
  const work = [{ kind: 'Initiative', id: ref, title: en ? 'Review ' + topic : '复核' + topic,
    summary: test === 'without-summary' ? '' : (en ? 'Prepare the instructions for ' + paraphrase : '准备' + paraphrase + '的操作说明'),
    status: 'planned', revision: 1, externalKey: key,
    relations: { forward: { decidedIn: test === 'unlinked' ? [] : [id(2)] } } }]
  const cards = test === 'without-card' ? [] : [{ scope: 'project', projectId, id: card, externalKey: 'LAB-NOTE-' + i,
    subject: subject + ' [' + key + ']', summary: en ? 'Refer to the signed checklist.' : '以签字确认后的清单为准。',
    snippet: 'record_ref = ' + (500 + i) }]
  return { now, old, ref, card, minutes, work, cards }
}

async function evaluate(dir, doc) {
  const en = Number(dir === 'zh-en'), ask = 1 - en, projectId = 'p-' + dir + '-' + doc
  const first = make(doc, en, projectId)
  const pair = test === 'competition'
  const sets = pair ? [first, make(doc ^ 1, en, projectId)] : [first]
  const data = assemble({ projectId }, 'sandbox', sets.flatMap(s => s.minutes), sets.flatMap(s => s.work),
    { project: { records: sets.flatMap(s => s.cards) }, user: { records: [] } })
  const g = prepare({ pool: data.candidates, workspaceId: 'synthetic', projectId,
    header: { headEventHash: 'sandbox', perPromptBytes: 1600 } }, () => true)
  assert.equal(g.eligible.length, sets.length * (test === 'without-card' ? 3 : 4))
  for (const [q, prompts] of rows.entries()) for (const style of ['topic', 'paraphrase']) {
    const query = style === 'topic' ? prompts[ask] : prompts[ask + 6]
    const { response, result, trace } = await decide(g, model,
      { slot: 'R', query, at: new Date().toISOString(), limit: 8 })
    const { refs, bytes } = result
    assert.equal(response.context.length, refs.length)
    assert.equal(Buffer.byteLength(response.context.join('\n')), bytes)
    assert(bytes <= 1600 && refs.every(r => g.hits.has(r)))
    assert(!trace.mandatory.length)
    for (const s of sets) {
      assert(!refs.includes(s.old))
      assert(test === 'unlinked' || !refs.includes(s.ref) || refs.includes(s.now))
    }
    const index = pair && (doc ^ 1) === q ? 1 : 0
    const { now, ref, card } = sets[index]
    const target = q === doc || index === 1
    const foreign = sets.filter(s => target && s.ref !== ref)
    const foreignLinks = foreign.flatMap(s => [s.ref, s.now, s.card])
    const toKind = r => g.hits.get(r.ref)?.kind
    log.push({ dir, doc, q, style, test, split, fixture, deliveredRefs: digest(JSON.stringify(refs)),
      target, adjacent: (q ^ 1) === doc, n: refs.length,
      current: refs.includes(now), work: refs.includes(ref), card: refs.includes(card),
      bytes, chosen: trace.model.selection, indexed: g.eligible.length,
      foreign: refs.filter(r => foreignLinks.includes(r)).length,
      selected: trace.model.selected.length, unrelated: refs.filter(r => ![ref, now, card].includes(r)).length,
      reviewed: (trace.model.cross_language ?? []).map(({ref, ...r}) => ({ ...r, kind: toKind({ref}) })),
      ms: Math.round(trace.elapsed_ms * 100) / 100 })
  }
}
try {
  for (const dir of ['zh-en', 'en-zh']) for (let doc = 0; doc < rows.length; doc++) await evaluate(dir, doc)
  assert.equal(log.length, 4 * rows.length ** 2)
  console.log(JSON.stringify(log))
} finally { model.close() }
