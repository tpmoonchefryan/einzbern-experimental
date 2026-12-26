// SPDX-License-Identifier: Apache-2.0
// Conservative, bounded intent check. A miss says nothing about which decision is current.
const notice = {
  zh: '本次未召回有效决定。沿用旧值前，请核对当前生效的决定及替代记录。',
  en: 'No current decision was retrieved. Check the active decision and its successors before reusing an earlier value.',
}

function language(text) {
  if (typeof text !== 'string' || text.length > 4096) return
  const q = text.normalize('NFKC').toLowerCase()
  if (/```|翻译|改写|润色|写故事|小说|(?:不要|无需|不必|禁止|别|不再).{0,12}(?:采用|使用|照搬|沿用|参考|复用|按|执行|查询|查找)|\b(?:translate|rewrite|fiction|story|do not|don't|never|ignore|discard)\b/u.test(q)) return
  if (/历史决定了|决策树|决策节点|\bdecision (?:node|tree|boundary|table)\b/u.test(q)) return
  const cn = /(?:上次|前次|此前|之前|先前|当时|原先|过去|历史|曾经|上一版|旧的?).{0,24}(?:决[定策]|定下|怎么定|敲定|确定的(?:限额|上限|规则|配置|版本|值)|约定|商定|批准|通过的方案|阈值|配置值|发布规则|参数值)/u
  const en = /\b(?:previous|prior|past|former|earlier|last|old|older|original|historical|previously)\b.{0,48}\b(?:decisions?|approved|agreed|agreement|decided|threshold|parameter value|release policy|settings?)\b/u
  if (cn.test(q) && /(?:按|照|沿用|采用|复用|执行|落实|回顾|找出|查|核对|确认|还记得|是什么|哪个|多少|如何|怎么|是否|哪条|有效|生效|作废|[?])/u.test(q)) return 'zh'
  if ((en.test(q) || /\b(?:(?:did|have) we (?:decide|agree|approve)|(?:value|limit|threshold) we (?:agreed|settled) on)\b/u.test(q)) &&
      /\b(?:use|apply|reuse|keep|follow|deploy|check|verify|confirm|recall|find|what|which|how|was|is|are|did|valid|superseded)\b/u.test(q)) return 'en'
}

// Kept separate from candidates, required pins, reasoning flags and byte receipts.
export function decisionRisk(query, context, budget) {
  if (!Array.isArray(context) || context.length || !Number.isSafeInteger(budget) || budget <= 0) return
  const message = notice[language(query)]
  if (message && Buffer.byteLength(message) <= budget) return { code: 'DECISION_UNVERIFIED', message }
}
