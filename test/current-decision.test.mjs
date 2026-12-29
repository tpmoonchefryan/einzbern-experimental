// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import test from 'node:test'
const root = new URL('../', import.meta.url)
const { projectKnowledge } = await import(new URL('engine/knowledge-view.mjs', root))
const { deliverDecisions, resolveDecision } = await import(new URL('engine/current-decision.mjs', root))
const h = { workspaceId:'workspace:t', version:4, headEventHash:'test-head' }
const at = '2026-02-01T00:00:00Z'
const time = i => '2026-01-' + String(i).padStart(2,'0') + 'T00:00:00Z'
const ref = i => 'minutes:m' + i + '#D1'
const entry = (i, text, more = {}) => ({ id:'minutes:m' + i, recordedAt:time(i), projectId:'project:a',
  decisions:[text], ...more })
const event = (i, next = i - 1) => entry(i, '对象：东站；字段：柜；值：柜' + i + '；记录编号：柜' + (i+10),
  { declarations: { supersedes:[{ decision:ref(next), by:ref(i) }] } })
const project = minutes => ({ ...projectKnowledge({ ...h, head:h.headEventHash, at, minutes }), ...h })
const ask = (gen, target, options) => deliverDecisions(gen, [target], options).results[0]
const query = { object:'东站', field:'柜' }
const chain = [entry(1, '对象：东站；字段：柜；值：柜1；记录编号：柜11'),
  ...Array.from({ length:12 }, (_, i) => event(i + 2))]

test('ordered, reversed and shuffled native chains agree, including explicit history and boundaries', () => {
  for (const rows of [chain, chain.toReversed(), chain.toSorted((a,b) => a.id.localeCompare(b.id))]) {
    const gen = project(rows)
    const path = resolveDecision(gen, ref(1)).path
    assert.deepEqual(path, chain.map((_, i) => ref(i + 1)))
    for (const input of [ref(1), query, { ...query, ref:ref(5) }]) {
      const result = ask(gen, input)
      assert.equal(result.status, 'current')
      assert.equal(result.ref, ref(13))
      assert.equal(result.value, '柜13')
      assert(!JSON.stringify(result).includes('柜23'))
    }
    assert.equal(ask(gen, ref(1), {history:true}).value, '柜1')
    assert.equal(ask(gen, query, {history:true}).reason, 'history_requires_ref')
    assert.equal(ask(gen, ref(1), {asOf:time(5)}).value, '柜5')
    assert.equal(ask(gen, query, {asOf:time(5)}).value, '柜5')
    assert.equal(ask(gen, ref(1), {asOf:'2026-01-04T23:59:59.999999999Z'}).value, '柜4')
    assert.equal(ask(gen, ref(5), {asOf:time(3)}).reason, 'future')
  }
})

test('withdrawal is final for a reference, yet an independent new decision can match the object', () => {
  const withdrawal = entry(14, 'Closed.', { declarations:{ withdraws:[ref(13)] } })
  for (const input of [query, ref(1), ref(13)]) {
    const gen = project([...chain, withdrawal])
    const output = deliverDecisions(gen, [input])
    assert.equal(output.results[0].status, 'withdrawn')
    assert.equal(output.bytes, 0)
    assert(!JSON.stringify(output).includes('柜13'))
    assert.equal(ask(gen, input, {asOf:time(13)}).value, '柜13')
  }
  const gen = project([...chain, withdrawal, entry(15, '对象：东站；字段：柜；值：新')])
  assert.equal(ask(gen, ref(1)).status, 'withdrawn')
  assert.equal(ask(gen, query).value, '新')
})

test('field selection never returns another object, field or duplicate label as fallback', () => {
  const data = JSON.stringify({ object:'东站', fields:{ 柜:'柜1', 日期:'unrequested', quantity:0, enabled:false, note:null } })
  const gen = project([entry(1, data), entry(2, '对象：西站；字段：柜；值：柜2'),
    entry(3, '对象：东站；字段：柜；值：柜3', { projectId:'project:b' })])
  assert.equal(ask(gen, query).status, 'conflict')
  assert.equal(ask(gen, { ...query, projectId:'project:b' }).value, '柜3')
  assert.equal(ask(gen, { ...query, projectId:'project:c' }).status, 'unknown')
  assert.equal(ask(gen, { ...query, field:'日期' }).value, 'unrequested')
  assert.equal(ask(gen, { ...query, field:'quantity' }).value, 0)
  assert.equal(ask(gen, { ...query, field:'enabled' }).value, false)
  assert.equal(ask(gen, { ...query, field:'note' }).valueState, 'empty')
  assert.equal(ask(gen, { ...query, ref:ref(1), field:'missing' }).reason, 'field_unknown')
  assert.equal(ask(gen, { ...query, ref:ref(2) }).reason, 'object_mismatch')
  assert.equal(ask(gen, { ...query, ref:ref(1), projectId:'project:b' }).reason, 'project_mismatch')
  const targets = [{ ...query, projectId:'project:a' }, { ...query, object:'西站' }]
  const response = deliverDecisions(gen, targets)
  assert.deepEqual(response.results.map(r => r.value), ['柜1', '柜2'])
  assert(!JSON.stringify(response).includes('unrequested'))
  assert(!JSON.stringify(response).includes('柜3'))
})

test('opaque prose, unresolved later text and a genuine current single sentence stay distinguishable', () => {
  const old = 'The storage box has a copper label.'
  const later = 'Replace that label with silver.'
  const gen = project([entry(1, old, { decisions:[old, later] }), entry(2, 'Stand on the north platform.')])
  const output = deliverDecisions(gen, [ref(1), 'minutes:m1#D2'])
  assert.equal(output.bytes, 0)
  assert.equal(ask(gen, ref(1), {history:true}).text, old)
  assert.equal(ask(gen, ref(2)).text, 'Stand on the north platform.')
  assert.equal(ask(gen, {ref:ref(2), field:'platform'}).reason, 'field_unknown')
  assert.equal(ask(gen, 'minutes:m2').reason, 'invalid_ref')
  assert.equal(ask(gen, 'minutes:m2#D2').reason, 'missing_ref')
})

test('missing, conflicting, circular and cross-project edges cannot deliver current content', () => {
  const mutate = f => {
    const gen = project(chain.slice(0, 2))
    const [a, b] = gen.byRef.values()
    f(a, b, gen.byRef)
    const result = deliverDecisions(gen, [ref(1)])
    assert.equal(result.bytes, 0)
    return result.results[0].reason
  }
  assert.equal(mutate((a,b,byRef) => byRef.delete(b.ref)), 'broken_successor')
  assert.equal(mutate((a,b) => { b.status = 'obsolete'; b.successor = a.ref }), 'successor_cycle')
  assert.equal(mutate(a => a.relations.push({ type:'supersededBy', ref:ref(5) })), 'conflict')
  assert.equal(mutate((a,b) => { b.source.projectId = 'project:other' }), 'project_mismatch')
})

test('content budget is based on escaped UTF-8, preserves whole clauses and never leaks a withheld value', () => {
  const gen = project([entry(1, 'Precise\ntext "行".'), entry(2, 'Another line.')])
  const targets = [ref(1), ref(2)]
  const all = deliverDecisions(gen, targets)
  assert.equal(all.bytes, Buffer.byteLength(all.context.join('\n')))
  assert.equal(all.context.length, 2)
  assert.deepEqual(JSON.parse(all.context[0]).text, 'Precise\ntext "行".')
  const smaller = deliverDecisions(gen, targets, {budget:all.bytes - 1})
  assert.equal(smaller.results[1].reason, 'over_budget')
  assert(!JSON.stringify(smaller).includes('Another line.'))
  assert.deepEqual(deliverDecisions(gen, targets, {budget:all.bytes}), all)
  assert.equal(deliverDecisions(gen, targets, {budget:0}).bytes, 0)
})

test('stale snapshots, invalidated generations and changed revision fail closed', () => {
  const gen = project(chain)
  const resident = { byRef:gen.byRef, header:h, valid:() => true }
  const input = {ref:ref(1), revision:gen.byRef.get(ref(1)).revision}
  assert.equal(ask(resident, input, {at, headEventHash:h.headEventHash}).ref, ref(13))
  for (const options of [{version:5}, {headEventHash:'wrong'}, {workspaceId:'wrong'}, {asOf:'2027-01-01T00:00:00Z'}]) {
    assert.throws(() => ask(gen, input, options), /snapshot_changed/)
  }
  assert.throws(() => ask(gen, { ...input, revision:'changed' }), /snapshot_changed/)
  assert.throws(() => ask(gen, { ...input, headEventHash:'wrong' }), /snapshot_changed/)
  let reads = 0
  assert.throws(() => ask({ ...resident, valid:() => ++reads === 1 }, input), /snapshot_changed/)
})

test('a replacement must match object, field and scope inferred from the requested decision', () => {
  const original = {object:'crate', field:'seal', scope:'west', value:'copper'}
  const start = entry(1, JSON.stringify(original))
  const successor = { declarations:{ supersedes:[{ decision:ref(1), by:ref(2) }] } }
  for (const [property, reason] of [['field','field_unknown'], ['object','object_mismatch'], ['scope','scope_mismatch']]) {
    const change = { ...original, [property]:'other', value:'hidden' }
    const gen = project([start, entry(2, JSON.stringify(change), successor)])
    const result = deliverDecisions(gen, [ref(1)])
    assert.equal(result.results[0].reason, reason)
    assert.equal(result.bytes, 0)
    assert(!JSON.stringify(result).includes('hidden'))
  }
})

test('a malformed or multi-field request cannot publish the entire raw assignment as a fallback', () => {
  const gen = project([entry(1, '{"object":"K","fields":{"x":1,"x":2}}'),
    entry(2, '{"object":"K","fields":{"x":1,"y":"secret"}}')])
  const result = deliverDecisions(gen, [ref(1), ref(2)])
  assert.deepEqual(result.results.map(r => r.reason), ['value_unknown','field_required'])
  assert.equal(result.bytes, 0)
  assert(!JSON.stringify(result).includes('secret'))
  assert.equal(ask(gen, {ref:ref(2),field:'x'}).value, 1)
  assert.equal(ask(gen, ref(2), { history:true }).text, '{"object":"K","fields":{"x":1,"y":"secret"}}')
})

test('a resident budget stays binding and duplicate targets fit once in context', () => {
  const gen = project(chain)
  const once = deliverDecisions(gen, [query])
  const duplex = deliverDecisions(gen, [query, ref(1)], {budget:once.bytes})
  assert.deepEqual(duplex.context, once.context)
  assert.equal(duplex.results.length, 2)
  assert.deepEqual(duplex.results.map(r => r.value), ['柜13', '柜13'])
  const resident = { byRef:gen.byRef, header:{ ...h, perPromptBytes:once.bytes - 1 }, valid:() => true }
  assert.equal(ask(resident, query, { budget:10000, at }).status, 'withheld')
})

test('literal candidate coverage is distinct from business value delivery', async () => {
  const { preferNativeDecisions, createRecallIndex } = await import('../engine/global-recall.mjs')
  const { compareRecall } = await import('../engine/recall-comparison.mjs')
  const view = project([entry(1, 'NODE-177 first'), entry(2, 'NODE-177 second')])
  const gen = { ...view, header: { perPromptBytes: 1600 } }
  const request = { query: 'NODE-177', limit: 8, head: view.head }
  assert.equal(preferNativeDecisions(gen, request), true)
  assert.equal(preferNativeDecisions(gen, { ...request, query: 'plain question' }), false)
  const index = createRecallIndex(view)
  assert.equal(compareRecall(index, request, { head: 'prior' }).fallback, 'model_unavailable_or_stale')
  const arms = compareRecall(index, request, { head: view.head, abstain: true })
  assert.equal(arms.fusion.refs.length, 0)
  assert.equal(arms.supplement.refs.length, 2)
})

test('specific prose objections veto only the addressed current decision at the applicable head', () => {
  const first = entry(1, '', { externalKey:'GATE-42', decisions:[
    'object=东站;field=柜;value=8', 'object=东站;field=灯;value=绿'] })
  const note = entry(2, 'GATE-42#D1 东站的柜已撤回，无后继。')
  const gen = project([first, note])
  for (const input of [ref(1), query]) {
    assert.equal(ask(project([first]), input).value, '8')
    const block = ask(gen, input)
    assert.equal(block.status, 'conflict')
    assert.deepEqual(block.evidenceRefs, [ref(1), ref(2)])
    assert.equal(block.value, undefined)
    assert.equal(ask(gen, input, { asOf:time(1) }).value, '8')
  }
  assert.equal(ask(gen, ref(1), { history:true }).value, '8')
  assert.equal(ask(gen, { object:'东站', field:'灯' }).value, '绿')
  for (const other of [{ ...note, projectId:'project:b' }, entry(2, 'GATE-42#D10 已撤回'),
    entry(2, '撤回方案待讨论'), entry(2, 'BIG-GATE-42#D1 已撤回')]) {
    assert.equal(ask(project([first, other]), query).value, '8')
  }
})

test('plain evidence is one sentence, never a guessed field or a rescue for a retired clause', () => {
  const first = entry(1, '东站的柜在南门。西侧售票处在维修。')
  const gen = project([first])
  const answer = ask(gen, query)
  assert.equal(answer.status, 'evidence')
  assert.equal(answer.sourceStatus, 'current')
  assert.equal(answer.format, 'prose')
  assert.equal(answer.text, '东站的柜在南门。')
  assert.equal(answer.value, undefined)
  assert.equal(ask(gen, query, { budget:1 }).status, 'withheld')
  assert.equal(ask(gen, { ...query, field:'车次' }).reason, 'not_found')
  assert.equal(ask(gen, { ...query, projectId:'project:b' }).reason, 'project_mismatch')
  assert.equal(ask(project([first,entry(2,'东站的柜在北门。')]), query).status, 'conflict')
  const withdrawn = entry(3, '撤回', { declarations:{ withdraws:[ref(1)] } })
  assert.equal(ask(project([first,withdrawn]), query).status, 'withdrawn')
})

test('format and insertion order do not decide a current value across applicable sources', () => {
  const one = entry(1, 'object=山岚;field=站台;value=西')
  const two = entry(2, '山岚的站台在北面。')
  const target = { object:'山岚', field:'站台' }
  for (const rows of [[one,two], [two,one]]) {
    const gen = project(rows)
    assert.equal(ask(gen,target).status, 'conflict')
    assert.equal(ask(gen,target,{ asOf:time(1) }).value, '西')
    assert.equal(ask(gen,ref(1),{ history:true }).value, '西')
  }
  const gen = project([one,{ ...two, projectId:'project:b' }])
  assert.equal(ask(gen,target).status, 'conflict')
  assert.equal(ask(gen,{ ...target, projectId:'project:a' }).value, '西')
  assert.equal(ask(gen,{ ...target, projectId:'project:b' }).text, two.decisions[0])
  assert.equal(ask(gen,{ ...target, projectId:'project:c' }).status, 'unknown')
  const newer = { ...two, declarations:{ supersedes:[{ decision:ref(1), by:ref(2) }] } }
  assert.equal(ask(project([one,newer]),target).text, two.decisions[0])
  const prior = { ...one, id:'minutes:m3', recordedAt:time(3),
    declarations:{ supersedes:[{ decision:ref(2), by:ref(3) }] } }
  assert.equal(ask(project([two,prior]),target).value, '西')
})

test('parallel claims are not a shared bag of object names, fields and values', () => {
  const cases = [
    ['雾灯的站台在东侧，桦木的窗口是十二号。','雾灯','窗口',null],
    ['雾灯未设置窗口，桦木的窗口是十二号。','雾灯','窗口',null],
    ['雾灯的站台在东侧，桦木的站台在西侧。','雾灯','站台','雾灯的站台在东侧'],
    ['雾灯的站台在东侧，窗口是十二号。','雾灯','窗口','窗口是十二号。'],
    ['雾灯的站台在东侧，窗口是十二号。','雾灯','站台','雾灯的站台在东侧'],
    ['雾灯与桦木的站台分别是东、西。','雾灯','站台',null],
    ['雾灯无窗口，桦木的窗口是十二号。','雾灯','窗口',null],
    ['雾灯的站台编号是七。','雾灯','站台',null],
    ['雾灯的站台在东侧。桦木的窗口是十二号。','雾灯','窗口',null],
    ['Willow has no berth, Maple uses berth 52.','Willow','berth',null],
    ['Willow uses gate 81, Maple uses berth 52.','Willow','berth',null],
    ['Willow uses berth 20, Maple uses berth 52.','Maple','berth','Maple uses berth 52.'],
    ['Willow uses berth 20 and gate 81.','Willow','berth','Willow uses berth 20'],
    ['The gate of Maple is 34, but the gate of Willow is 91.','Maple','gate','The gate of Maple is 34'],
  ]
  for (const [text,object,field,expected] of cases) {
    const result = deliverDecisions(project([entry(1,text)]), [{object,field}])
    if (expected) {
      assert.equal(result.results[0].text, expected, text)
      assert.ok(text.includes(expected))
    } else {
      assert.deepEqual(result.context, [], text)
      assert.notEqual(result.results[0].reason, 'not_found')
    }
  }
})

test('an accompanying prose notice cannot downgrade a native withdrawal', () => {
  const before = entry(1, 'object=Aster;field=gate;value=A7')
  const notice = entry(2, 'Withdraw Aster gate.', { declarations:{ withdraws:[ref(1)] } })
  const target = { object:'Aster', field:'gate' }
  for (const rows of [[before,notice], [notice,before]]) {
    assert.equal(ask(project(rows),target).status, 'withdrawn')
  }
  assert.equal(ask(project([before,entry(2,notice.decisions[0])]),target).status, 'conflict')
})

test('literal subjects, attributes and compound values survive coordination intact', () => {
  for (const [object,field,text] of [
    ['和平与发展馆','入口','和平与发展馆的入口是西门。'],
    ['松柏','收发和配送点','松柏的收发和配送点为内港。'],
    ['Lake and Hill','food and drink','Lake and Hill uses food and drink vendor Pine and Oak.'],
    ['青石','配色','青石的配色是蓝、白以及金色。'],
    ['青石','店铺','青石的店铺是 River and Lake。'],
  ]) {
    const gen = project([entry(1,text)])
    assert.equal(ask(gen,{ object, field }).text,text)
    assert.equal(ask(gen,{ object, field },{budget:3}).status,'withheld')
  }
  for (const [text,object,field,expected] of [
    ['山田的店铺为 Hill and Bay，而石门的店铺为 Pine。','山田','店铺','山田的店铺为 Hill and Bay'],
    ['Lake uses berth 51 and Pine uses berth 32.','Lake','berth','Lake uses berth 51'],
    ['白松的入口在东面以及出口在北面。','白松','入口','白松的入口在东面'],
  ]) assert.equal(ask(project([entry(1,text)]),{object,field}).text,expected)
})

test('questions and agendas do not supply or displace a value', () => {
  for (const text of ['下次会议讨论东站的柜。','议题：东站的柜。','东站的柜在哪里？','东站的柜']) {
    assert.equal(ask(project([chain[0],entry(2,text)]),query).value,'柜1')
    assert.equal(ask(project([entry(2,text)]),query).text,undefined)
  }
  for (const text of [ref(1)+' 并未撤回，继续沿用。',ref(1)+' was not withdrawn and remains valid.']) {
    assert.equal(ask(project([chain[0],entry(2,text)]),query).value,'柜1')
  }
  for (const text of [ref(1)+' 已撤回。',ref(1)+' 未撤回，继续有效，但现已作废。',ref(1)+' 是否撤回？','对 '+ref(1)+' 提出异议。','东站的柜改为甲。']) {
    assert.equal(ask(project([chain[0],entry(2,text)]),query).status,'conflict')
  }
})

test('standalone addressed notices do not poison neighboring prose in the same record', () => {
  const text = '东站的柜在南门。'
  const rows = [entry(1, '', { decisions:[text, 'minutes:m2#D1 已撤回。', 'minutes:m3#D1 并未撤回，继续沿用。'] }),
    entry(2,'object=北站;field=柜;value=C'), entry(3,'object=南站;field=柜;value=D')]
  assert.equal(ask(project(rows),query).text,text)
  assert.equal(ask(project(rows),{ object:'南站', field:'柜' }).value,'D')
  const same = entry(1,'',{ decisions:[text, 'minutes:m1#D1 已撤回。'] })
  assert.equal(ask(project([same]),query).reason,'textual_objection')
})

test('a topic copula and an exact restatement are not competing facts', () => {
  const prior = entry(1,'object=云港;field=货位;value=铜')
  const target = { object:'云港', field:'货位' }
  const sibling = entry(2,'',{ decisions:['霜林的货位为青。',ref(1)+' 云港的货位并未撤回，继续沿用。'] })
  assert.equal(ask(project([prior,sibling]),{ object:'霜林',field:'货位' }).text,'霜林的货位为青。')
  for (const text of ['本周讨论议题是云港的货位。','会议主题为云港的货位。','议题是云港的货位，松涛的货位为红。','议程：云港的货位。']) {
    const topic = entry(2,text)
    assert.equal(ask(project([topic]),target).reason,'value_unknown')
    assert.equal(ask(project([prior,topic]),target).value,'铜')
  }
  for (const text of [ref(1)+' 云港的货位并未撤回，继续沿用。',ref(1)+' 中的“云港的货位”并未撤回，继续有效。',
    '云港的货位（'+ref(1)+'）并未撤回，继续沿用。']) {
    assert.equal(ask(project([prior,entry(2,text)]),target).value,'铜',text)
  }
  for (const text of ['议题是云港的货位为蓝。','议题是云港的货位，改为翠。','议题是云港的货位，云港的货位为红。',
    ref(1)+' 云港的货位已撤回。',ref(1)+' 云港的货位并未撤回，继续沿用，但有异议。',
    ref(1)+' 云港的货位改为甲，未撤回，继续有效。']) {
    const result = ask(project([prior,entry(2,text)]),target)
    assert.equal(result.value,undefined,text)
    assert.equal(result.text,undefined,text)
  }
})

test('withdrawal record cannot reintroduce its subject through a field lookup', () => {
  for (const old of [chain[0],entry(1,'东站的柜在南门。')]) {
    for (const text of ['东站的柜在南门。','东站的柜在南门，从此不再有效。','东站的柜停止使用。']) {
      const notice = entry(2,'',{ decisions:[text,'东站的售票口在桥头。','西站的柜在北门。'],
        declarations:{ withdraws:[ref(1)] } })
      for (const rows of [[old,notice],[notice,old]]) {
        const gen = project(rows)
        for (const target of [ref(1),query]) {
          const result = deliverDecisions(gen,[target])
          assert.equal(result.results[0].status,'withdrawn',text)
          assert.equal(result.bytes,0)
        }
        assert.equal(ask(gen,{ object:'东站',field:'售票口' }).text,'东站的售票口在桥头。')
        assert.equal(ask(gen,{ object:'西站',field:'柜' }).text,'西站的柜在北门。')
        assert.equal(ask(gen,ref(1),{history:true}).status,'historical')
        assert.ok(ask(gen,query,{asOf:time(1)}).ref)
        const fresh = project([...rows,entry(3,'东站的柜在北坡。')])
        assert.equal(ask(fresh,query).text,'东站的柜在北坡。')
        assert.equal(ask(fresh,ref(1)).status,'withdrawn')
      }
    }
  }
})

test('a dependent tail cannot be silently dropped to fit the answer', () => {
  for (const tail of ['，今后不再适用。','，有效至周末。','，现改为南侧。','，后续以公告为准。',
    '，但已停用。','，自下周启用。','；仅在节日开放。','而后变更为西口。','，交接前另行通知。','，下个月起为北侧。']) {
    const gen = project([entry(1,'东站的柜在桥头'+tail)])
    for (const budget of [1,2000]) assert.equal(deliverDecisions(gen,[query],{budget}).bytes,0,tail)
  }
  for (const text of ['Birch uses lane 8, until Monday.','Birch uses lane 8 but is now closed.',
    'Birch uses lane 8, effective next month.','Birch uses lane 8, now lane 4.','Birch uses lane 8 but only on Sundays.']) {
    assert.equal(deliverDecisions(project([entry(1,text)]),[{object:'Birch',field:'lane'}]).bytes,0,text)
  }
  const gen = project([entry(1,'东站的柜在桥头，但现已停止使用，西站的柜在楼上。')])
  assert.equal(ask(gen,query).text,undefined)
  assert.equal(ask(gen,{object:'西站',field:'柜'}).text,'西站的柜在楼上。')
})

test('a separate successor within a withdrawal record retains its native authority', () => {
  const one = entry(1,'',{ decisions:['object=东站;field=柜;value=C1','object=北站;field=柜;value=D1'] })
  const update = entry(2,'',{ decisions:['东站的柜为 C1，今后不再适用。','北站的柜在山顶。'],
    declarations:{ withdraws:[ref(1)],supersedes:[{ decision:'minutes:m1#D2',by:'minutes:m2#D2' }] } })
  const gen = project([one,update])
  assert.equal(ask(gen,query).status,'withdrawn')
  assert.equal(ask(gen,{ object:'北站',field:'柜' }).text,'北站的柜在山顶。')
  assert.equal(ask(gen,'minutes:m1#D2').reason,'object_mismatch')
  const before = { ...one, decisions:[one.decisions[0],'北站的柜在山下。'] }
  assert.equal(ask(project([before,update]),'minutes:m1#D2').ref,'minutes:m2#D2')
})
