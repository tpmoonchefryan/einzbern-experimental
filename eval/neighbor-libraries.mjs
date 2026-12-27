// SPDX-License-Identifier: Apache-2.0
// Matched, isolated Chinese/English project queries, no live trials.
// node eval/neighbor-libraries.mjs <emx root> <model config> <split> <condition> [--absent]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [src, cfg, split, condition, option] = process.argv.slice(2)
assert(['development', 'validation', 'application', 'transfer'].includes(split))
assert(['linked', 'mixed', 'personal', 'direct', 'unlinked', 'unmarked', 'small-budget'].includes(condition))
assert(option === undefined || (option === '--absent' && ['development', 'validation'].includes(split) &&
  ['linked', 'direct'].includes(condition)))
const load = file => import(pathToFileURL(resolve(src, file)))
const { prepare } = await load('engine/generation.mjs')
const { assemble } = await load('engine/library.mjs')
const { decide } = await load('policies/resident.mjs')
const { Resident } = await load('runtime/resident.mjs')
const sha = input => createHash('sha256').update(input).digest('hex')
const source = readFileSync(join(import.meta.dirname, 'operational-' + split + '.tsv'))
const data = source.toString('utf8').trim().split('\n').map(s => s.split('\t'))
assert(data.length === 32 && data.every(r => r.length === 8 && r.every(Boolean)))
for (let j = 0; j < 8; j++) assert.equal(new Set(data.map(r => r[j])).size, 32)

const seq = n => Array.from({ length: n }, (_, i) => i)
const tests = []
// Each query sees a library containing its topic, a library containing
// only its near neighbor, and one containing neither. All sizes are equal.
for (const size of [2, 8, 16]) {
  for (let lo = 0; lo < 32; lo += size) {
    const docs = seq(size).map(i => lo + i)
    tests.push({ size, docs, present: docs, distant: docs.map(i => (i + 16) % 32) })
  }
  for (let lo = 0; lo < 32; lo += 2 * size) for (const parity of [0, 1]) {
    const docs = seq(size).map(i => lo + 2 * i + parity)
    tests.push({ size, docs, neighbor: docs.map(i => i ^ 1) })
  }
}
const id = (i, n) => sha('synthetic-' + i + '-' + n).slice(0, 24)

function entry(i, lang, projectId) {
  const en = condition === 'mixed' && (i & 2) ? 1 - lang : lang
  const topic = data[i][en], detail = data[i][en + 2], heading = data[i][en + 4]
  const ref = 'work:' + id(i, 0), key = 'PLAN-' + (700 + i)
  const older = 'minutes:' + id(i, 1), active = 'minutes:' + id(i, 2)
  const misc = 'minutes:' + id(i, 3), card = 'knowledge:' + id(i, 4)
  const current = active + '#D1', previous = older + '#D1'
  const decidedIn = condition === 'unlinked' ? [] : [condition === 'direct' ? active : older]
  const work = { id: ref, externalKey: key, kind: 'Initiative', status: 'planned', revision: 2,
    title: en ? 'Procedure for ' + topic : topic + '的操作安排',
    summary: en ? 'Document the process for ' + detail : '编写' + detail + '的执行办法',
    relations: { forward: { decidedIn } } }
  const minutes = [
    { id: older, title: 'Retired', decisions: [{ number: 1, status: 'obsolete',
      text: topic, supersededBy: { decision: current } }] },
    { id: active, title: en ? 'Instructions' : '执行说明', decisions: [{ number: 1, status: 'valid',
      text: (en ? 'For ' + detail + ' submit sheet ' : detail + '需要提交单据') + 'P' + (20 + i) }] },
    { id: misc, title: en ? 'Routine review' : '常规复核', decisions: [{ number: 1, status: 'valid',
      text: en ? 'Hold a review every third Tuesday.' : '每月第三个周二进行复核。' }] },
  ]
  const personal = condition === 'personal'
  const note = { id: card, externalKey: 'CARD-' + (900 + i),
    ...(personal ? { scope: 'user' } : { scope: 'project', projectId }),
    subject: heading + (condition === 'unmarked' ? '' : ' [' + key + ']'),
    summary: en ? 'Keep the original receipt.' : '请留存原始凭据。', snippet: 'number = ' + (300 + i) }
  return { i, lang: en, work, minutes, note, refs: [ref, current, (personal ? 'user/' : '') + card],
    previous, auxiliary: misc + '#D1' }
}

// Extra independent questions change the requested operation or entity
// while keeping one side of the original subject. Never feed labels to R.
const absent = option === '--absent' && readFileSync(join(import.meta.dirname,
  split === 'development' ? 'operational-absent.tsv' : 'operational-absent-validation.tsv'))
const questions = absent && absent.toString('utf8').trim().split('\n').slice(1).map(line => line.split('\t'))
if (absent) {
  assert.equal(questions.length, 48)
  assert(questions.every(([kind, zh, en, other], i) =>
    kind === ['action', 'entity', 'unrelated'][Math.floor(i / 16)] && zh && en && !other))
  for (const j of [0, 1]) {
    const all = new Set([...questions.map(r => r[j + 1]), ...data.map(r => r[j])])
    assert.equal(all.size, 80)
  }
}

const { run, python } = JSON.parse(readFileSync(cfg))
const model = new Resident(run, { python, timeoutMs: 180000 })
const records = []
const budget = condition === 'small-budget' ? 310 : 1600
async function evaluate(dir, sample, reversed) {
  const lang = Number(dir === 'zh-en')
  const projectId = 'comparison-' + dir
  const { docs, size } = sample
  const sets = (reversed ? docs.toReversed() : docs).map(i => entry(i, lang, projectId))
  const notes = scope => ({ records: sets.map(s => s.note).filter(x => x.scope === scope) })
  const { candidates } = assemble({ projectId }, 'sandbox', sets.flatMap(s => s.minutes), sets.map(s => s.work),
    { project: notes('project'), user: notes('user') })
  const g = prepare({ pool: candidates, workspaceId: 'synthetic', projectId,
    header: { headEventHash: 'sandbox', perPromptBytes: budget } }, () => true)
  assert.equal(g.eligible.length, 4 * size)
  assert.equal(g.hits.size, 4 * size)
  for (const item of sets) {
    assert(!g.hits.has(item.previous))
    assert(item.refs.every(ref => g.hits.has(ref)))
  }
  async function trial(regime, q, probeLang, style, query) {
    const { result, response, trace } = await decide(g, model, {
      slot: 'R', query, at: new Date().toISOString(), limit: 8 })
    const { refs, bytes } = result
    assert(!trace.mandatory.length)
    assert(bytes <= budget && refs.length <= 8 && refs.every(r => g.hits.has(r)))
    assert.equal(response.context.length, refs.length)
    assert.equal(Buffer.byteLength(response.context.join('\n')), bytes)
    assert.equal(new Set(refs).size, refs.length)
    const code = ref => {
      const s = sets.find(item => item.refs.includes(ref) || item.auxiliary === ref)
      return s.i * 4 + (s.auxiliary === ref ? 3 : s.refs.indexOf(ref))
    }
    const ids = refs.map(code)
    if (!['direct', 'unlinked'].includes(condition)) {
      for (const s of sets) if (refs.includes(s.refs[0])) assert(refs.includes(s.refs[1]))
    }
    // Group labels exist only downstream of the serving path. No text is exported.
    const scores = absent ? trace.model.group_scores ?? trace.model.cross_language : trace.model.cross_language
    const evidence = condition === 'linked' && split === 'development' && !reversed ?
      (scores ?? []).map(({ ref, ...item }) => [code(ref), item]) : undefined
    records.push({ dir: probeLang ? 'en-zh' : 'zh-en', size, reversed, regime, q, style, ids, bytes,
      ...(absent ? { first: docs[0], related: ['action', 'entity'].includes(regime) && docs.includes(2 * (q % 16)) } : {}),
      reason: trace.model.selection, selected: trace.model.selected.length, evidence })
  }

  if (absent) {
    for (const [q, [regime, zh, en]] of questions.entries()) {
      const text = lang ? zh : en
      const prompts = { topic: text,
        wrapped: lang ? '请查一下之前关于' + text + '的决定。' : 'What was previously agreed about ' + text + '?',
        instructions: lang ? '我需要准备' + text + '的交接材料。' : 'Prepare a handoff on ' + text + '.' }
      for (const [style, query] of Object.entries(prompts)) await trial(regime, q, 1 - lang, style, query)
    }
  }
  for (const regime of absent ? ['present'] : ['present', 'neighbor', 'distant']) for (const q of sample[regime] ?? []) {
    const own = sets.find(s => s.i === q)
    assert.equal(!!own, regime === 'present')
    assert.equal(sets.some(s => s.i === (q ^ 1)), regime !== 'distant')
    const probeLang = condition === 'mixed' && (q & 2) ? lang : 1 - lang
    const question = data[q][probeLang]
    const prompts = { topic: question, conversational: data[q][probeLang + 6],
      wrapped: probeLang ? 'What was previously agreed about ' + question + '?' : '请查一下之前关于' + question + '的决定。' }
    for (const [style, query] of Object.entries(prompts)) await trial(regime, q, probeLang, style, query)
  }
}

try {
  for (const dir of ['zh-en', 'en-zh']) for (const sample of tests) {
    if (absent && !sample.present) continue
    for (const reversed of absent ? [false] : [false, true]) await evaluate(dir, sample, reversed)
  }
  assert.equal(records.length, absent ? 6912 : 3456)
  console.log(JSON.stringify({ source: sha(source), split, condition, budget,
    ...(absent ? { absent: sha(absent) } : {}), records }))
} finally { model.close() }
