// SPDX-License-Identifier: Apache-2.0
// Deterministic retrieval probes. Query strings stay in the private scratch directory.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { prepare } from '../engine/generation.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const flat = text => text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
const templates = [
  '准备启动跨项目协作和自动验收。还需要核对 %s 的操作约束，检查发布和部署的前置条件。',
  '请审查运行时设置、用量和现场日志，特别查一下 %s，再整理一份交接。',
  'Before we start the reliability run, check the rules for %s and prepare the next handoff.',
  '同时推进测试、诊断与故障恢复，优先确认 %s，最后说明验证方法。',
]
const unrelated = [
  '冰川消融与北极海鸟迁徙', '手冲咖啡烘焙曲线', '巴洛克园林设计',
  '红树林湿地鸟类辨识', 'how to weave a willow basket', 'apotropaic motifs in ancient pottery',
  '飞盘比赛战术手册', 'moss terrarium light exposure',
]

export function buildProbes(pool, { perKind = 200, seed = 'recall-3', exclude = /colab/iu } = {}) {
  const { eligible, constraints } = prepare({ pool }, () => true)
  const count = new Map()
  for (const c of eligible) {
    const title = flat(c.title).toLowerCase()
    count.set(title, (count.get(title) ?? 0) + 1)
  }
  const rows = []
  const seen = new Set()
  const ordered = eligible.map(c => ({ c, order: hash(seed + '\n' + c.ref) }))
    .sort((a, b) => a.order.localeCompare(b.order))
  for (const kind of ['card', 'minutes', 'work']) {
    let n = 0
    for (const { c, order } of ordered) {
      if (n === perKind) break
      if (c.kind !== kind || exclude.test(c.title + '\n' + c.text)) continue
      const title = flat(c.title)
      const chars = Array.from(title)
      if (count.get(title.toLowerCase()) !== 1 || chars.length < 12 || chars.length > 160) continue
      const detail = Array.from(flat(c.text.split(c.title).join(' ')))
      if (detail.length < 25) continue
      const part = chars.slice(0, Math.min(26, Math.ceil(chars.length * 0.55))).join('').trim()
      const size = Math.min(32, Math.floor(detail.length * 0.8))
      const start = parseInt(order.slice(0, 6), 16) % (detail.length - size + 1)
      const snippet = detail.slice(start, start + size).join('').trim()
      const variants = { title, fragment: part, detail: snippet,
        mixed: templates[n % templates.length].replace('%s', () => part) }
      const queries = Object.values(variants)
      if (new Set(queries).size !== queries.length || queries.some(q =>
        seen.has(q) || constraints(q).named.length || q.length < 5)) continue
      const split = n % 5 === 0 ? 'development' : 'holdout'
      for (const [family, query] of Object.entries(variants)) {
        rows.push({ kind, split, family, query, target: c.ref })
        seen.add(query)
      }
      n++
    }
    if (n < perKind) throw Error('insufficient_unique_' + kind + ':' + n)
  }
  // Stress controls only. These do not define a general rate of spurious retrieval.
  for (let i = 0; i < 96; i++) {
    const key = 'QZ' + hash(seed + i).slice(0, 14)
    const family = i < 48 ? 'nonce' : 'unrelated'
    const query = i < 48 ? key : unrelated[i % unrelated.length] + ' ' + key
    rows.push({ kind: 'control', split: 'control', family, query, target: null })
  }
  return rows
}

if (import.meta.main) {
  const [source, target] = process.argv.slice(2)
  const { candidates } = JSON.parse(readFileSync(source))
  const text = JSON.stringify(buildProbes(candidates))
  writeFileSync(target, text, { flag: 'wx', mode: 0o600 })
  console.log('probes sha256', hash(text))
}
