// SPDX-License-Identifier: Apache-2.0
import { fragmentOnly, semanticChoice } from './semantic.mjs'

// A single English retrieval clause can obscure its subject in a Chinese
// collection. Retain a contiguous span only. Never split a comparison,
// rewrite identifiers or feed a generated translation to the model.
const words = new Set(('a an the i we you our my would can could please help me to with of in up ' +
  'find look retrieve recall search check summarize show list tell review read locate what have has had was is are were ' +
  'previous previously prior earlier originally present latest current old existing recorded approved ' +
  'task topic request work history notes records entries policy policies decisions decided decide ' +
  'agreement agreed requirements guidance rules information context discussions discussed').split(' '))
const intent = /\b(find|look|retrieve|recall|search|check|summarize|show|list|tell|review|read|locate|decided|agreed|discussed|task|topic|request)\b/iu
const simple = clause => intent.test(clause) && clause.toLowerCase().split(/\s+/u).every(v => words.has(v))

export function englishSubject(text) {
  if (text.length > 384 || !/^[A-Za-z\s.'?-]+$/u.test(text) ||
      /\b(not|no|never|except|excluding|instead|without|versus|vs|or|and|but|unless|neither|nor)\b/iu.test(text)) return
  const parts = text.trim().replace(/[.?]$/u, '').split(/[.?]\s*/u)
  if (parts.length > 2 || (parts[1] !== undefined && !simple(parts[1]))) return
  const lead = /\s+(about|on|for|regarding|concerning|concerns|related to|with respect to)\s+/iu.exec(parts[0])
  if (!lead || !simple(parts[0].slice(0, lead.index))) return
  const subject = parts[0].slice(lead.index + lead[0].length).trim()
  if ((subject.match(/[A-Za-z]{3,}/gu) ?? []).length >= 4) return subject
}

export function querySubject(text) {
  if (!/[\u3400-\u9fff]/u.test(text)) return englishSubject(text)
  if (text.length > 160 || /不要|别查|除了|排除|忽略|比较|对比|而非|以及|或者|并且|并非/u.test(text)) return
  const match = /^(?:请|麻烦|帮我|请帮我)?(?:回顾|查找|查一下|查询|核对|整理|总结)?(?:之前|此前|先前|过去|上次)?(?:关于|有关|针对)([\u3400-\u9fff]{6,}?)，?(?:的|都|曾经)?(?:有哪些|有什么|做过哪些|作过哪些|做了什么|是怎么)?(?:要求|记录|约定|决议|决定|规定|结论|讨论)(?:的|吗|呢)?[？?。]?$/u.exec(text.trim())
  return match?.[1]
}

export function retrievalSubject(text, evidence, pool) {
  const first = evidence?.[0]
  if (!first || first.score < .22 || evidence.length < 3) return
  // Shortlists from a large collection are not complete pair evidence.
  // The English direction can also use a strong, full-pool work match.
  if (pool.length >= 24) return englishSubject(text)
  if (!first.subject || evidence.length !== pool.length) return
  return querySubject(text)
}

// Recovery requires agreement on the leading record (or the very same
// verified work/decision pair), even if the focused view appears strong.
export function subjectChoice(original, focused, pool, links, slots) {
  if (fragmentOnly(original) || fragmentOnly(focused)) return
  const [a, b] = original ?? []
  const [first] = focused ?? []
  if (!b || !first || a.score < .22 || !Number.isFinite(first.background_rms) ||
      first.score < 3.25 * first.background_rms ||
      !Number.isFinite(first.background_peak) || first.score - first.background_peak < .10) return
  const choice = semanticChoice(focused, pool, links, slots)
  if (!choice || !choice.refs.includes(a.ref) || !choice.refs.includes(first.ref)) return
  const pair = choice.refs.length >= 2
  if (!pair && pool.length < 24) return
  if (pool.length < 24 && (!first.subject || !a.subject)) return
  if (pair && (!choice.refs.slice(0, 2).includes(a.ref) || !choice.refs.slice(0, 2).includes(b.ref))) return
  const other = original[pair ? 2 : 1]
  if (!other || a.score - other.score < .04) return
  const work = pool.find(item => item.kind === 'work' && choice.refs.includes(item.ref))
  if (!work || work.status !== 'valid') return
  if (choice.reason === 'cross_language_comparison') return choice
  return { refs: choice.refs, reason: 'cross_language_focused' }
}
