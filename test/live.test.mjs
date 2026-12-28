import { test } from 'node:test'
import assert from 'node:assert/strict'
import { live } from '../policies/live.mjs'
import { snapshot, verifyReview } from '../engine/library.mjs'
import { hookOutput, promptOf, trigger } from '../hosts/protocol.mjs'
import { ReplayError } from '../runtime/contract.mjs'

const at = '2026-12-26T00:00:00Z'
const query = '核对 DEMO-STORY-101 的现行约束'
const base = { workspaceId: 'test-library', headEventHash: 'head-1' }
const story = 'work:101'
const middle = 'minutes:b#D1'
const current = 'minutes:c#D2'

function libraryFixture() {
  const native = {
    ...base, schemaVersion: 'tcrn.recall-candidates.v1', reasonCode: 'RECALL_READY',
    perPromptBytes: 1600, context: ['Story · DEMO-STORY-101 · 原工单 · ' + story],
    knowledgeReasonCode: 'KNOWLEDGE_LIST_READY', userKnowledgeReasonCode: 'KNOWLEDGE_LIST_READY',
    governanceReview: { reasonCode: 'NO_TARGETED_DECISIONS', targetProjectId: 'project:a', references: [] },
  }
  const minutes = ['a','b','c','d'].map((key, i) => ({
    id: 'minutes:' + key, projectId: 'project:a', title: '规则 ' + key, externalKey: 'MIN-' + key,
    decisions: [{ number: i === 2 ? 2 : 1, text: key, status: i < 2 ? 'obsolete' : 'valid',
      supersededBy: i < 2 ? { decision: i === 0 ? middle : current } : null }],
  }))
  const work = [{ id: story, revision: 3, projectId: 'project:a', externalKey: 'DEMO-STORY-101',
    kind: 'Story', title: '原工单', status: 'done', relations: { forward: { decidedIn: ['minutes:a'] } } }]
  const lib = {
    projectId: 'project:a', workspaceId: base.workspaceId, minutes, work, response: native,
    calls: [], cards: [], cardHead: 'cards-1',
    native: async () => structuredClone(native),
    async invoke(verb, args, user) {
      this.calls.push(verb)
      if (verb === 'project-list') return { ...base, records: [{ id: this.projectId, name: 'Test project',
        revision: 1 }], total: 1, truncated: false }
      if (verb === 'knowledge-list') {
        const records = user ? [] : this.cards
        return { records, snapshot: this.cardHead, offset: 0, total: records.length, truncated: false, reasonCode: 'KNOWLEDGE_LIST_READY' }
      }
      const records = verb === 'work-list' ? work : minutes
      return { ...base, records, truncated: false, total: records.length }
    },
  }
  return lib
}

function runner(act = () => {}) {
  return {
    model(slot, mode) {
      return { mode, bundle_id: 'bundle',
        async infer(request) {
          const override = act(request)
          const ranked = request.candidates.map(({ ref, revision }) => ({ ref, revision, score: 1 }))
          return { trace_id: request.trace_id, slot, bundle_id: 'bundle', elapsed_ms: 2,
            reason_code: 'test', ranked, abstain: ranked.length === 0, ...override }
        },
      }
    },
  }
}

test('R resolves an explicit done Story through two revisions even on model abstention', async () => {
  const lib = libraryFixture()
  const runtime = runner(input => {
    assert.deepEqual(input.candidates.map(c => c.ref), ['project:a', 'minutes:d#D1'])
    return { abstain: true }
  })
  const output = await live(lib, runtime, { query, mode: 'lora', at })
  assert.deepEqual(output.result.refs, [story, current])
  assert.equal(output.result.bytes, Buffer.byteLength(output.response.context.join('\n')))
  assert.equal(output.trace.applied_mode, 'lora')
  assert.deepEqual(output.response.governanceReview, lib.response.governanceReview)
})

test('explicit decision pins survive silence and withdrawal never fabricates a successor', async () => {
  const lib = libraryFixture()
  const runtime = runner(() => ({ abstain: true }))
  const options = { query: 'MIN-a#D1', mode: 'lora', at }
  assert.deepEqual((await live(lib, runtime, options)).result.refs, [current])
  lib.minutes[0].decisions[0].supersededBy = null
  assert.deepEqual((await live(lib, runtime, options)).result.refs, [])
})

test('shadow delivery exactly preserves E and includes candidates absent from its context', async () => {
  const lib = libraryFixture()
  const output = await live(lib, runner(), { query, mode: 'shadow', at })
  assert.deepEqual(output.response, lib.response)
  assert.deepEqual(output.trace.model.result.refs, [story, current, 'project:a', 'minutes:d#D1'])
  const control = await live(lib, null, { query, at })
  assert.deepEqual(output.response, control.response)
})

test('reader restores native results on inference error, overflow, cycles or scope mismatch', async () => {
  for (const reason of ['inference_timeout', 'mandatory_over_budget', 'successor_cycle', 'scope_mismatch']) {
    const lib = libraryFixture()
    if (reason === 'mandatory_over_budget') lib.response.perPromptBytes = 70
    if (reason === 'successor_cycle') lib.minutes[1].decisions[0].supersededBy = { decision: 'minutes:a#D1' }
    if (reason === 'scope_mismatch') lib.minutes[1].projectId = 'project:other'
    const model = runner(() => {
      if (reason === 'inference_timeout') throw new ReplayError(reason)
    })
    const output = await live(lib, model, { query, at, mode: 'lora' })
    assert.equal(output.trace.fallback, reason)
    assert.deepEqual(output.response, lib.response)
  }
})

test('a head change during inference uses only the current engine response', async () => {
  const lib = libraryFixture()
  const model = runner(() => {
    lib.response.headEventHash = 'new'
    lib.response.context = []
  })
  const result = await live(lib, model, { query, at, mode: 'lora' })
  assert.equal(result.trace.fallback, 'snapshot_changed')
  assert.deepEqual(result.response.context, [])
  assert.equal(result.response.headEventHash, 'new')
})

test('a card change invalidates a model result even when the ledger head is unchanged', async () => {
  const lib = libraryFixture()
  const result = await live(lib, runner(() => { lib.cardHead = 'cards-2' }), { query, at, mode: 'lora' })
  assert.equal(result.trace.fallback, 'snapshot_changed')
})

test('targeted governance requires a matching scoped receipt, and incomplete review stops inference', async () => {
  const lib = libraryFixture()
  const reference = { ref: 'minutes:gov#D1', sourceProjectId: 'project:b' }
  lib.response.governanceReview.references.push(reference)
  lib.response.governanceReview.reasonCode = 'GOVERNANCE_INCOMPLETE'
  await assert.rejects(live(lib, runner(() => assert.fail('model must not run')), { query, at, mode: 'lora' }), /unresolved_review/)
  lib.response.governanceReview.reasonCode = 'GOVERNANCE_REVIEW_REQUIRED'
  const receipt = {
    ...base, reasonCode: 'GOVERNANCE_READY', decision: { ref: reference.ref, status: 'valid' },
    source: { projectId: 'project:b', libraryId: lib.workspaceId },
    target: { projectId: lib.projectId, libraryId: lib.workspaceId },
  }
  lib.verify = async () => receipt
  await verifyReview(lib, lib.response, at)
  receipt.target.projectId = 'wrong'
  await assert.rejects(verifyReview(lib, lib.response, at), /unresolved_review/)
})

test('W separates minutes from cards, strips relations and never sends draft text to E', async () => {
  const lib = libraryFixture()
  lib.cards.push({ id: 'card:1', scope: 'project', externalKey: 'K1', projectId: lib.projectId,
    subject: '现行条款', summary: '摘要' })
  lib.native = async text => {
    assert.equal(text, 'EMX-W-scope-check')
    return lib.response
  }
  const options = { query: '写入草稿', slot: 'W', mode: 'lora', at }
  const cards = await live(lib, runner(), { ...options, kind: 'card' })
  assert.deepEqual(cards.response.suggestions, ['card:1'])
  const unrelated = await live(lib, runner(), options)
  assert.deepEqual(unrelated.response.suggestions, [])
  assert.equal(unrelated.trace.fallback, null)
  lib.minutes[2].decisions[0].text = '写入草稿前检查来源'
  lib.minutes[3].decisions[0].text = '写入草稿后核对版本'
  const minutes = await live(lib, runner(), options)
  assert.deepEqual(minutes.response.suggestions, [current, 'minutes:d#D1'])
  assert.deepEqual(minutes.trace.model.selected, minutes.response.suggestions)
  assert.equal(JSON.stringify(minutes.response).includes('supersede'), false)
  lib.response.knowledgeReasonCode = 'KNOWLEDGE_PARTIAL_STATE'
  const degraded = await live(lib, runner(), { ...options, kind: 'card' })
  assert.equal(degraded.trace.fallback, 'project_cards_unavailable')
  assert.deepEqual(degraded.response.suggestions, [])
})

test('a resident session reuses only a head- and card-matched candidate set', async () => {
  const lib = libraryFixture()
  const cache = {}
  const first = await snapshot(lib, lib.response, at, cache)
  const second = await snapshot(lib, lib.response, at, cache)
  assert.equal(first.candidates, second.candidates)
  assert.equal(lib.calls.filter(k => k === 'minutes-list').length, 1)
  lib.cardHead = 'next'
  assert.equal((await snapshot(lib, lib.response, at, cache)).candidates, first.candidates)
  lib.cards.push({ id: 'card:added', scope: 'project', projectId: lib.projectId })
  assert.notEqual((await snapshot(lib, lib.response, at, cache)).candidates, first.candidates)
})

test('native Codex and Antigravity event formats inject exactly once and ignore non-prompt events', () => {
  assert.equal(promptOf('codex', { prompt: 'hello' }), 'hello')
  assert.equal(promptOf('antigravity', { lastUserInput: 'hello', invocationNum: 1 }), null)
  assert.equal(promptOf('codex', { hook_event_name: 'PreToolUse', prompt: 'hidden' }), null)
  assert.equal(JSON.parse(hookOutput('codex', ['line'])).hookSpecificOutput.additionalContext, 'line')
  assert.equal(JSON.parse(hookOutput('antigravity', ['line'])).injectSteps[0].systemMessage.systemMessage, 'line')
  assert.equal(hookOutput('antigravity', []), '{}')
  assert.equal(hookOutput('codex', []), '')
  assert.equal(trigger({ prev_tool_error: true, turns_since_last_recall: 3 }).rule, 'now')
  assert.equal(trigger({ prev_tool_error: true, turns_since_last_recall: 1 }).rule, 'later')
  assert.equal(trigger({ prev_tool_error: true, already_shown_count: 1 }).rule, 'silent')
})
