// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { semanticChoice } from '../policies/semantic.mjs'

const stats = {}
const sha = url => createHash('sha256').update(readFileSync(new URL(url, import.meta.url))).digest('hex')
for (const line of readFileSync(process.argv[2], 'utf8').trim().split('\n')) {
  const { lang, size, target, evidence, dense, score, gap } = JSON.parse(line)
  const pool = evidence.map(({ ref }) => ({ ref, kind: 'work', status: 'valid' }))
  const [a,b] = evidence
  const arms = {
    lexical: null, dense, denseGate: score >= 0.84 && gap >= 0.02 ? dense : null,
    symmetric: a?.ref, floorOnly: a?.score >= 0.47 ? a.ref : null,
    singleView: semanticChoice(evidence.map(({ score, ref }) => ({ score, ref })), pool, new Map(), 3)?.refs[0],
    marginOnly: a && a.score - (b?.score ?? 0) >= 0.07 ? a.ref : null,
    guarded: semanticChoice(evidence, pool, new Map(), 3)?.refs[0],
  }
  for (const [key, pick] of Object.entries(arms)) {
    for (const group of ['all', lang, size, lang + '/' + size]) {
      const groupStats = stats[group] ??= {}
      const c = groupStats[key] ??= { positive: 0, hit: 0, wrong: 0, negative: 0, false: 0 }
      if (target == null) {
        c.negative++
        if (pick != null) c.false++
      } else {
        c.positive++
        if (pick === target) c.hit++
        else if (pick != null) c.wrong++
      }
    }
  }
}
console.log(JSON.stringify({ topics: sha('./bilingual.tsv'), policy: sha('../policies/semantic.mjs'), stats }, null, 2))
