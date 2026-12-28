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
  [/\b(?:colou?rs?|colores)\b|颜色|顏色|色彩/gu, 'color'],
  [/\b(?:peso|mass|tonnage)\b|重量/gu, 'weight'],
  [/\b(?:cierr[ae][ns]?|cerrar|cerrad[oa]s?|closure|closes)\b/gu, 'closure'],
  [/\b(?:abre[ns]?|aperturas?|abrir|abiert[oa]s?|opening|opens)\b/gu, 'opening'],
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
  // In a time question both the action and its subject matter. The relative
  // clause can name the anchor without making it the subject of that action.
  const action = /\bcu[aá]ndo\s+(?:se\s+)?([\p{L}]+)\s+(?:el|la|los|las)\s+([\p{L} ]+?)(?=\s+(?:que|asociad[oa]s?|relacionad[oa]s?)\b|\s*[?]?$)/u.exec(text)
  if (action) return action[1] + ' ' + action[2]
  return /\b(?:what|which|how long|how much)\s+(?:(?:is|are)\s+)?(?:the\s+)?([\p{L} -]+?)(?=\s+(?:of|for|on|at|in|from|do|does|is|are|should|can)\b|\s*[?]?$)/u.exec(text)?.[1]
    ?? /\bqu[eé]\s+([\p{L} -]+?)\s+(?:es|tiene|usa|utiliza)\b/u.exec(text)?.[1]
    ?? /(?:哪个|哪一|什么)([\p{Script=Han}]{2,})[?？。]?$/u.exec(text)?.[1]
    ?? /(?:^|的)\s*([^的?？。]+?)(?:是|有)(?:多少|多久|什么|哪|几)/u.exec(text)?.[1]
    ?? /の([^のは?？。\s]+)は(?:何|ど)/u.exec(text)?.[1]
}

// Only join a field across a separator that is present in the candidate.
// Two arbitrary matching parts do not prove the missing boundary bigram.
const compact = text => text.replace(/(?<=\p{Script=Han})(?:\s*的\s*|\s+)(?=\p{Script=Han})/gu, '')

function valueSubject(text) {
  return /(?:^|的)\s*([^的是?。\s]{2,}?)(?:是|的)?(?:什么|哪种)?(?:颜色|顏色|色彩)/u.exec(text)?.[1]
    ?? /\b(?:at|on|for|of|in)\s+(?:(?:the|an?|its)\s+)?([\p{L} -]+?)(?=\s+(?:used|linked|connected|paired|for|of|that|which)\b|\s*[?]?$)/u.exec(text)?.[1]
}

// A typed value is evidence only in its own clause. In particular the
// quantity of some cargo does not tell us the limit of a nearby structure.
// Keep the particle at the clause boundary. The reference carries the
// original wording, including negation, rather than an inferred color.
const hue = /(?:是|为|為|呈|:)\s*[\p{Script=Han}]{0,4}(?:[红紅橙黄黃绿綠青蓝藍紫黑白灰棕褐粉]色?|[金银銀]色)[的了]?$/u
const mass = /(?<![a-z\d])\d+(?:[.,]\d+)*\s*(?:(?:ton(?:ne)?s?|kilograms?|grams?|pounds?|lbs?|kg|g|oz)\b|吨|噸|公斤|千克)/u

function hasValue(clause, field, requested) {
  if (field === 'color') return hue.test(clause)
  if (field !== 'weight') return false
  const quantity = mass.exec(clause)
  if (!quantity) return false
  if (!requested.includes('limit')) return true
  return /\blimit\s*(?:is|of|:|=)?\s*$/u.test(clause.slice(0, quantity.index))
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
  const requested = field && terms(field)
  const compactField = field && /^[\p{Script=Han} ]+$/u.test(field) && compact(field)
  const scoped = requested?.find(word => ['color', 'weight', 'opening', 'closure'].includes(word))
  const qualifiers = scoped && [...requested.filter(word => word !== scoped), ...terms(valueSubject(request) ?? '')]
  function boundToSubject(title, content) {
    if (title.has(scoped) && qualifiers.every(word => title.has(word))) return true
    for (const clause of content.split(/[;。!?、]|(?<!\d)[.,]|[.,](?!\d)/u)) {
      const words = new Set(terms(clause))
      if (!qualifiers.every(word => title.has(word) || words.has(word))) continue
      if (words.has(scoped) || hasValue(clause.trim(), scoped, requested)) return true
    }
    return false
  }
  function describe(ref) {
    const row = byRef.get(ref)
    const heading = normalize([row.title, ...(row.aliases ?? [])].join(' '))
    const content = normalize(scoped ? (row.text ?? '').replace(/[\r\n]+/gu, ';') : row.text ?? '')
    const title = new Set(terms(heading))
    const body = new Set(terms(content))
    if (compactField && compact(heading + ' ' + content).includes(compactField)) {
      for (const word of requested) body.add(word)
    }
    const grounded = scoped && boundToSubject(title, heading + ';' + content)
    const supports = word => word === scoped ? grounded : title.has(word) || body.has(word)
    return { title, supports }
  }
  const none = (reason, considered = []) => ({ selected: [], reason, considered })
  if (!owners) {
    if (namespaces.has(namespaceOf(code))) return none('entity_not_found')
    // A literal mention in prose is not a declaration. It may rule out an
    // unsupported named field, but cannot authorize new relation expansion.
    const mentions = lexical.get(code)
    if (field && mentions?.length === 1) {
      const [ref] = mentions
      const { supports } = describe(ref)
      if (requested.length && !requested.every(supports)) {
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
  const focus = requested?.length ? requested : words
  const scores = []
  for (const ref of considered) {
    if (relation && ref === anchor) continue
    const { title, supports } = describe(ref)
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
