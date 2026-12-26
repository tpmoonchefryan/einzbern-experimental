// SPDX-License-Identifier: Apache-2.0
// Exhaustive four-event schedules. The two shorter policies are prefixes of the
// same execution. These are coverage counts, not estimates of real error rates.
import assert from 'node:assert/strict'
import { recover, warmIndex } from '../hosts/recovery.mjs'
import { advise } from '../hosts/advisory.mjs'
import { decisionRisk } from '../policies/decision-risk.mjs'

const events = ['ok','snapshot_changed','index_building','service_closed','EPIPE','ECONNRESET',
  'scope_mismatch','unsafe_source','inactive','service_deadline','private-sentinel']
const binding = { libraryId:'a', libraryPath:'/a', entry:{ projectId:'p', projectPath:'/a/p' } }
const options = { pause() {}, now: () => 0 }
const proof = { user:'/u' }
const deferred = { diagnostic:{ route:'deferred', slot:'W', head:'a' },
  response:{ headEventHash:'a', suggestions:[], fallback:'index_building' } }

async function schedules(slot) {
  const counts = { cases:0, first:0, withinTwo:0, withinFour:0, exhausted:0, refused:0 }
  for (let i=0; i<events.length**4; i++) {
    const sequence = Array.from({length:4}, (_,n)=>Math.floor(i/events.length**n)%events.length)
    const terminal = sequence.findIndex(index=>index===0 || index>=6)
    let n = 0
    function infer(control) {
      control.checkScope(binding,proof)
      const event = events[sequence[n++]]
      if (event === 'index_building' && slot === 'W') return deferred
      if (event !== 'ok') throw Error(event)
      if (slot === 'warm') return { epoch:'a', response:{head:'a', indexReady:true,
        indexes:{R:'ready', minutes:'ready', card:'ready'} } }
      return { diagnostic:{ slot, route:'model', head:'a' }, response:{headEventHash:'a', suggestions:[]} }
    }
    let diag
    try {
      const result = slot === 'warm' ? await warmIndex((start,c)=>infer(c), true, options) :
        slot === 'W' ? await advise(infer,options.pause,options.now) : await recover(slot,infer,options)
      diag = result.diagnostic
    } catch (e) { diag = e.diagnostic }
    const ok = ['model','ready'].includes(diag.route)
    assert.equal(n,terminal<0 ? 4 : terminal+1)
    assert.equal(ok,terminal>=0 && sequence[terminal]===0)
    assert.equal(diag.attempts,n)
    assert.deepEqual(diag.retries,sequence.slice(0,n-1).map(index=>events[index]))
    assert.equal(diag.retryDetails.length,n-1)
    assert(!JSON.stringify(diag).includes('private-sentinel'))
    counts.cases++
    if (ok && n===1) counts.first++
    if (ok && n<=2) counts.withinTwo++
    if (ok) counts.withinFour++
    else if (terminal<0) counts.exhausted++
    else counts.refused++
  }
  return counts
}

// Each template is varied in project and subject. Count templates separately
// so that repeated phrasings don't look like independent language examples.
const positive = [
  '按上次的决定执行', '请确认此前批准的方案是否有效', '之前约定的阈值是多少？', '原先定下的发布规则是什么？',
  '还能沿用先前的配置值吗', '请帮我查询历史决策', '请核对上一版通过的方案', '照旧的参数值执行',
  '还记得当时怎么定的吗', '继续落实上次确定的限额', 'What was the previous decision?',
  'Apply the earlier approved rule', 'Is the original threshold still valid?', 'What did we decide?',
  'Check our previously agreed value', 'Use the old settings', 'Please follow the last release policy',
  'Which prior decision is active?', 'Can we keep the value we settled on?', 'Reapply yesterday’s limit',
]
const negative = [
  '发布流水线的签名格式', '上次的测试通过了吗', '翻译上次的决定', '别沿用之前的参数值',
  '请执行当前配置', '写故事，让主角回顾此前的决定', '之前的构建为什么失败', '帮我确认会议时间',
  '请解释决策树的训练方法', '这段历史决定了什么？', 'Which deployment failed last night?',
  'Use the new threshold', 'Write a story about the previous decision', 'Do not use the previous decision',
  'How does a decision tree work?', 'Translate the last decision into Japanese', 'Set a new threshold',
  'How is the last decision node evaluated?', 'Replace the old settings with new defaults', 'Describe today’s rollout',
]

const morePositive = [
  '按当时约定的参数重跑', '找出之前的发布规则', '前次商定的重试间隔还算数吗？', '核对上一版配置值是否有效',
  '还可以复用此前定下的值吗？', 'Does our previous agreement still apply?', 'Check the older approved value',
  'Verify the last agreed setting', 'Was the prior decision superseded?', 'Can we reuse the original threshold?',
]
const moreNegative = [
  '解释一下历史决策树的剪枝方法', '上次的例会是什么时候？', '现在有哪些可用的配置值？', '不要复用旧的阈值',
  '按最新纪要执行', 'Where is the decision table?', 'Discard the old settings', 'What was the last error?',
  'Why did our previous build fail?', 'How is the decision boundary defined?',
]

function reminders(yes, no) {
  const stats = { templates:yes.length+no.length, tp:0, fn:0, fp:0, tn:0, protected:0 }
  const missed = new Set(), extra = new Set()
  for (let project=0; project<10; project++) {
    for (const topic of ['API','cache','index','archive','pipeline','audit','quota','release','queue','export']) {
      for (const [phrases, expected] of [[yes,true],[no,false]]) {
        for (const phrase of phrases) {
          const query = '[LAB-'+project+' '+topic+'] '+phrase
          const warning = decisionRisk(query, [], 1600)
          if (expected && !warning) missed.add(phrase)
          if (!expected && warning) extra.add(phrase)
          stats[expected ? warning ? 'tp' : 'fn' : warning ? 'fp' : 'tn']++
          assert.equal(decisionRisk(query, ['current'], 1600), undefined)
          assert.equal(decisionRisk(query, [], 8), undefined)
          stats.protected += 2
        }
      }
    }
  }
  return { ...stats, missed:[...missed], extra:[...extra] }
}
console.log(JSON.stringify({ schedules:{ R:await schedules('R'), W:await schedules('W'), warm:await schedules('warm') },
  reminders:reminders(positive, negative), additional:reminders(morePositive,moreNegative) }, null, 2))
