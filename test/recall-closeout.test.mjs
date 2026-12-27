// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { semanticChoice, comparisonVerdict } from '../policies/semantic.mjs'
import { latencySummary } from '../eval/recall-closeout.mjs'

test('a card with another decision cannot independently corroborate a weak linked pair', () => {
  const pool = [
    { ref:'work:one', kind:'work', key:'TASK-ONE', title:'确认来访登记要求' },
    { ref:'minutes:live#D1', kind:'minutes', title:'来访登记说明' },
    { ref:'knowledge:note', kind:'card', scope:'project', title:'接待人信息 [TASK-ONE]' },
    { ref:'minutes:other#D1', kind:'minutes', title:'下次复核日期' },
  ].map(row => ({ status:'valid', revision:'1', text:row.title, ...row }))
  const links = new Map([[pool[0].ref, [pool[1].ref]]])
  const evidence = [.32, .26, .16, .10].map((score, i) => ({ ref:pool[i].ref, score,
    background_rms:.07, background_peak:.10 }))
  assert.deepEqual(semanticChoice(evidence, pool, links, 3)?.refs, [pool[1].ref, pool[0].ref, pool[2].ref])
  const ambiguous = pool.map(row => row.kind === 'card' ? { ...row, decidedIn:['minutes:other'] } : row)
  assert.equal(semanticChoice(evidence, ambiguous, links, 3), undefined)
  assert.equal(semanticChoice(evidence, pool, new Map(), 3), undefined)
  const personal = pool.map(row => row.kind === 'card' ? { ...row, scope:'user' } : row)
  assert.equal(semanticChoice(evidence, personal, links, 3), undefined)
})

test('comparison diagnostics preserve distinct missing evidence and measured rejection gates', () => {
  const choice = { reason:'cross_language_comparison' }
  const proof = { score:.6, margin:.05, alignment:.12, others:[.3] }
  const inspect = update => comparisonVerdict(choice, 'full title', { ...proof, ...update }, ['other title'])
  assert.deepEqual(inspect({}), { accepted:true, reason:'confirmed' })
  assert.equal(inspect({ alignment:null }).reason, 'alignment_unavailable')
  assert.equal(inspect({ alignment:.099999 }).reason, 'term_alignment')
  assert.equal(inspect({ margin:null }).reason, 'fragment_unavailable')
  assert.equal(inspect({ margin:.024999 }).reason, 'fragment_lead')
  assert.equal(inspect({ others:[] }).reason, 'title_scores_unavailable')
  assert.equal(inspect({ others:[.575001] }).reason, 'title_lead')
})

test('tail summaries use nearest rank, separate first projection work and retain every sample', () => {
  const rows = Array.from({ length:101 }, (_, i) => ({ elapsedMs:i + 1,
    phase:i ? 'projection-reuse' : 'process-first', direction:'en-zh', axis:'object',
    relation:'linked', form:'label', style:'topic' }))
  const summary = latencySummary(rows)
  assert.deepEqual(summary.all, { n:101, p50:51, p95:96, p99:100, max:101, mean:51 })
  assert.equal(summary['process-first'].n, 1)
  assert.equal(summary['projection-reuse'].n, 100)
  assert.throws(() => latencySummary([{ ...rows[0], elapsedMs:NaN }]))
})
