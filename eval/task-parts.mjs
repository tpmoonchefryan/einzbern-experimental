// SPDX-License-Identifier: Apache-2.0
// Offline, synthetic, mutually exclusive work scopes. Substitute an action,
// an object, or split them across two work items in one test library.
// The runtime sees ordinary documents and a single unlabelled request.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const sha = token => createHash('sha256').update(token).digest('hex')
const seq = n => Array.from({ length:n }, (_, i) => i)
export function matrix(source) {
  const [labels, ...lines] = source.trim().split('\n')
  assert.equal(labels, 'field\tzh\ten\tzhAlias\tenAlias')
  assert.equal(lines.length, 64)
  const scenes = new Map()
  for (const domain of seq(8)) {
    const fields = lines.slice(domain * 8, domain * 8 + 8).map(line => line.split('\t'))
    assert(fields.every((a, i) => a.length === 5 && a.every(Boolean) && a[0] === (i < 4 ? 'object' : 'action')))
    for (const column of [1,2,3,4]) assert.equal(new Set(fields.map(row => row[column])).size, 8)
    for (const object of seq(4)) for (const action of seq(4)) {
      const [,name, noun, other, phrase] = fields[object]
      const [,actionZh, actionEn, aliasZh, aliasEn] = fields[4 + action]
      const label = domain * 16 + object * 4 + action
      scenes.set(label, { label, topic:[name + '的' + actionZh, actionEn + ' ' + noun],
        alias:[other + aliasZh, aliasEn + ' ' + phrase],
        note:[other + actionZh + '凭据', 'Receipt for ' + actionEn + ' ' + phrase] })
    }
  }
  for (const lang of [0,1]) for (const kind of ['topic','alias','note'])
    assert.equal(new Set([...scenes.values()].map(s => s[kind][lang])).size, 128)
  return scenes
}

export function *libraries() {
  for (const domain of seq(8)) {
    const code = (obj, act) => 16 * domain + obj * 4 + act
    for (const i of seq(4)) for (const j of [0,2]) {
      const one = code(i, j), two = code(i ^ 1, j + 1)
      yield { domain, axis:'action', docs:[one, code(i, j + 1)], probes:seq(4).map(k => code(i, k)) }
      yield { domain, axis:'object', docs:[code(j, i), code(j + 1, i)], probes:seq(4).map(k => code(k, i)) }
      yield { domain, axis:'split', docs:[one,two], probes:[one,two,code(i, j + 1),code(i ^ 1, j)] }
    }
  }
}

export function partRecords(scene, lang, projectId, relation, form) {
  const id = suffix => sha('test-' + scene.label + '-' + suffix).slice(0,24)
  const key = 'TASK-' + id('key').slice(0,10).toUpperCase()
  const ref = 'work:' + id('ref'), card = 'knowledge:' + id('note')
  const old = 'minutes:' + id('old'), live = 'minutes:' + id('live')
  const routine = 'minutes:' + id('other')
  const topic = scene.topic[lang], detail = scene.alias[lang]
  const title = form === 'plain' ? topic : lang ? 'Guidelines for ' + topic : topic + '的工作流程'
  const work = { id:ref, externalKey:key, kind:'Initiative', status:'planned', revision:2, title,
    summary:lang ? 'Document the steps for ' + detail : '完成' + detail + '的说明',
    relations:{ forward:{ decidedIn:[relation === 'linked' ? old : live] } } }
  const minutes = [
    { id:old, title:'Closed', decisions:[{ number:1, status:'obsolete', text:topic,
      supersededBy:{ decision:live + '#D1' } }] },
    { id:live, title:lang ? 'Current instructions' : '生效要求', decisions:[{
      number:1, status:'valid', text:lang ? 'Submit a receipt when ' + detail : detail + '后提交回执' }] },
    { id:routine, title:lang ? 'Schedule' : '日程', decisions:[{ number:1, status:'valid',
      text:lang ? 'Meet on the second Wednesday.' : '每月第二个周三开会。' }] },
  ]
  const note = { id:card, externalKey:'MEMO-' + id('key').slice(-10).toUpperCase(),
    scope:'project', projectId, subject:scene.note[lang] + ' [' + key + ']',
    summary:lang ? 'File the original copy.' : '保留凭据的原件。', snippet:'receipt' }
  return { work, minutes, note, old:old + '#D1', label:scene.label, refs:[ref,live + '#D1',card,routine + '#D1'] }
}

export function partPrompts(scene, lang) {
  const focus = scene.topic[1-lang]
  return { topic:focus, alias:scene.alias[1-lang],
    lookup:lang ? '请查一下之前关于' + focus + '的决定。' : 'What was previously agreed about ' + focus + '?' }
}

export async function measure(src, cfg, split, relation, form) {
  assert(['development','check'].includes(split))
  assert(['linked','direct'].includes(relation))
  assert(['plain','label'].includes(form))
  const load = name => import(pathToFileURL(resolve(src, 'emx', name)))
  const { prepare } = await load('engine/generation.mjs')
  const { assemble } = await load('engine/library.mjs')
  const { decide } = await load('policies/resident.mjs')
  const { Resident } = await load('runtime/resident.mjs')
  const source = readFileSync(join(import.meta.dirname, 'task-parts-' + split + '.tsv'), 'utf8')
  const { version, installTreeDigest } = JSON.parse(readFileSync(join(src, 'manifest.json')))
  const scenes = matrix(source)
  const { run, python } = JSON.parse(readFileSync(cfg))
  const model = new Resident(run, { python, timeoutMs:180000 })
  const rows = []
  const budget = 1600
  try {
    for (const lang of [0,1]) for (const [index, library] of [...libraries()].entries()) for (const reverse of [false,true]) {
      const { docs, probes } = library
      const projectId = 'parts-' + lang
      const groups = (reverse ? docs.toReversed() : docs).map(x => partRecords(scenes.get(x), lang, projectId, relation, form))
      const { candidates } = assemble({ projectId }, 'sandbox', groups.flatMap(s => s.minutes), groups.map(s => s.work),
        { project:{ records:groups.map(s => s.note) }, user:{ records:[] } })
      const g = prepare({ pool:candidates, workspaceId:'synthetic', projectId, header:{ headEventHash:'sandbox',
        perPromptBytes:budget } }, () => true)
      const code = new Map()
      for (const group of groups) {
        assert(!g.hits.has(group.old))
        for (const [i, ref] of group.refs.entries()) {
          assert(g.hits.has(ref))
          code.set(ref, 4 * group.label + i)
        }
      }
      assert(g.eligible.length === 8 && g.hits.size === 8 && code.size === 8)
      for (const q of probes) {
        const prompts = partPrompts(scenes.get(q), lang)
        for (const [style, query] of Object.entries(prompts)) {
          const { result, response, trace } = await decide(g, model, { slot:'R', query, limit:8, at:new Date().toISOString() })
          assert.equal(trace.mandatory.length,0)
          const { refs, bytes } = result
          assert(refs.length <= 8 && refs.every(ref => code.has(ref)) && new Set(refs).size === refs.length)
          assert(bytes <= budget && bytes === Buffer.byteLength(response.context.join('\n')) &&
            refs.length === response.context.length)
          if (relation === 'linked') for (const { refs:[work, decision] } of groups)
            assert(!refs.includes(work) || refs.includes(decision))
          rows.push({ lang, index, q, style, reverse, ids:refs.map(ref => code.get(ref)),
            reason:trace.model.selection, bytes, selected:trace.model.selected.length })
        }
      }
    }
    assert.equal(rows.length, 9216)
    return { version, installTreeDigest, split, fixture:sha(source), budget, relation, form, rows }
  } finally { model.close() }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 7)
  console.log(JSON.stringify(await measure(...process.argv.slice(2))))
}
