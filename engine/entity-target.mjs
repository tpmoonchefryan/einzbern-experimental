// SPDX-License-Identifier: Apache-2.0

// Normalize attribute names on both sides. These are lexical equivalents,
// never a mapping from an entity (or a question) to a target. Other names,
// including local terminology, can match the record and its aliases directly.
const labels = [
  [/\b(?:channels?|canal|canales)\b|信道|频道|頻道|チャンネル/gu, 'channel'],
  [/\b(?:codes?|códigos?)\b|代码|编码|码|コード/gu, 'code'],
  [/\bcalibraci[oó]n\b|校准|校正/gu, 'calibration'],
  [/\b(?:measures?|measuring|mide|medir)\b|测量|測定/gu, 'measure'],
  [/\bplataforma\b|站台|プラットフォーム/gu, 'platform'],
  [/\b(?:estado|estatus)\b|状态|状態/gu, 'status'],
  [/\bversi[oó]n\b|版本|バージョン/gu, 'version'],
  [/\b(?:ubicaci[oó]n|lugar)\b|位置|場所/gu, 'location'],
  [/\bpropietario\b|所有者|负责人|担当者/gu, 'owner'],
]
const filler = new Set(('is it was be to do of in on at as or by an about his her their our my your its ' +
  'es el la en las los una de del se para con este usa utiliza cuál esta used using current ' +
  '对应 使用 当前 这个 哪个 信息 资料 详情 关联 相关 连接 配套 接続 関連 情報').split(' '))
const identifier = value => /\d/u.test(value) && /\p{L}/u.test(value) && /[-_.:/#]/u.test(value)
const general = /^(?:\s|\p{P}|\b(?:what|which|is|the|a|describe|about|tell|me|show|find|details?|info(?:rmation)?|overview|please|de|información)\b|の|情報|詳細|概要|について|请|介绍|查看|查询|的|资料|详情|信息|是什么)*$/u
const linksOnly = /^(?:\s|\p{P}|\b(?:what|which|is|the|to|show|find|related|relations?|linked|links?|connected|dependencies|items?|records?)\b|关联|相关|配套|连接|接続|関連|先|的|の|设施|记录|项)*$/u
const inputAction = /\b(?:enter|input|type in|introducir|ingresar)\b|输入|入力/u

// Prefer the requested field over incidental subject words. If the syntax
// is unfamiliar, keep the whole question and look for distinctive overlap.
function fieldOf(text) {
  return /\b(?:what|which|how long|how much)\s+(?:(?:is|are)\s+)?(?:the\s+)?([\p{L} -]+?)\s+(?:of|for|on|at|in|from|do|does|is|are|should|can)\b/u.exec(text)?.[1]
    ?? /(?:哪个|哪一|什么)([\p{Script=Han}]{2,})[?？。]?$/u.exec(text)?.[1]
    ?? /的([^的?？。\s]+?)(?:是|有)(?:多少|多久|什么|哪)/u.exec(text)?.[1]
    ?? /の([^のは?？。\s]+)は(?:何|ど)/u.exec(text)?.[1]
}

// Resolve only the literal anchor and its live one-hop neighbourhood.
// Neither the intercepted code nor the project is evidence for a field.
export function resolveEntityTarget({ query, semantic = [], entities, namespaces, lexical,
  neighbors, byRef, tokens, normalize, namespaceOf, related }) {
  const text = normalize(query)
  const codes = [...tokens(text)].filter(word => namespaces.has(namespaceOf(word)) || identifier(word))
  if (codes.length !== 1) return
  const [code] = codes
  const owners = entities.get(code)
  const request = text.replaceAll(code, ' ').trim()
  const field = fieldOf(request)
  function terms(value) {
    for (const [pattern, label] of labels) value = value.replace(pattern, ' ' + label + ' ')
    return [...tokens(value)].filter(word => !filler.has(word) && !identifier(word) && !related.test(word))
  }
  function describe(ref) {
    const row = byRef.get(ref)
    const title = new Set(terms(normalize([row.title, ...(row.aliases ?? [])].join(' '))))
    const body = new Set(terms(normalize(row.text ?? '')))
    return { ref, title, body }
  }
  const none = (reason, considered = []) => ({ selected: [], reason, considered })
  if (!owners) {
    if (namespaces.has(namespaceOf(code))) return none('entity_not_found')
    // A literal mention in prose is not a declaration. It may rule out an
    // unsupported named field, but cannot authorize new relation expansion.
    const mentions = lexical.get(code)
    if (field && mentions?.length === 1) {
      const [ref] = mentions
      const words = terms(field)
      const { title, body } = describe(ref)
      if (words.length && !words.every(word => title.has(word) || body.has(word))) {
        return none('entity_attribute_missing', [ref])
      }
    }
    return
  }
  if (owners.length !== 1) return none('entity_ambiguous', [...owners])
  const [anchor] = owners
  const direct = { selected: [anchor], reason: 'exact_entity', considered: [anchor] }
  if (general.test(request)) return direct
  const links = neighbors(anchor)
  const considered = [anchor, ...links]
  const linked = ref => ({ selected: [ref, anchor], reason: 'entity_link', considered })
  const relation = related.test(request)
  if (relation && linksOnly.test(request)) {
    return links.length === 1 ? linked(links[0]) : none(links.length ? 'entity_ambiguous' : 'entity_not_found', considered)
  }

  const words = terms(request)
  const requested = field && terms(field)
  const focus = requested?.length ? requested : words
  const scores = []
  for (const ref of considered) {
    if (relation && ref === anchor) continue
    const { title, body } = describe(ref)
    const supports = word => title.has(word) || body.has(word)
    const supported = focus.filter(supports)
    // An input action can ask for a value without naming its field.
    const input = inputAction.test(request) && ['code', 'pin', 'key', 'password', 'value'].some(word => title.has(word))
    // A shared noun alone cannot establish a qualified field such as a
    // purchase date when only the installation date is known.
    if (!input && (!supported.length || requested?.length && supported.length < requested.length)) continue
    const extras = words.filter(word => !focus.includes(word) && supports(word)).length
    scores.push({ ref, matched: supported.length, extras, heading: supported.filter(word => title.has(word)).length })
  }
  if (!scores.length) return none('entity_attribute_missing', considered)
  scores.sort((a, b) => b.matched - a.matched || b.extras - a.extras || b.heading - a.heading)
  const [first] = scores
  const tied = scores.filter(row => row.matched === first.matched && row.extras === first.extras && row.heading === first.heading)
  if (tied.length === 1) return first.ref === anchor ? { ...direct, considered } : linked(first.ref)
  // A validated semantic lead may distinguish the owner from one grounded
  // neighbour. It cannot choose between two indistinguishable neighbours.
  const targets = tied.filter(row => row.ref !== anchor)
  if (targets.length !== 1) return none('entity_ambiguous', considered)
  if (relation || semantic[0] === targets[0].ref) return linked(targets[0].ref)
  return { ...direct, considered, alternative: targets[0].ref }
}
