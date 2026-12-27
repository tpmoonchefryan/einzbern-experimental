// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { bundleEntry } from '../.baselines/einzbern/scripts/lib/bundle.mjs'
import { annotateWork, recordMinutes, validateWorkspace } from '../.baselines/einzbern/dist/build/packages/core/src/workspace.js'
import { workContent } from '../.baselines/einzbern/dist/build/packages/core/src/work-content.js'
import { workflowStatus } from '../.baselines/einzbern/dist/build/packages/core/src/work-validation.js'
import { workAcceptanceProblems } from '../.baselines/einzbern/dist/build/packages/core/src/work-acceptance.js'
import { removeGate, setGate } from '../.baselines/einzbern/dist/build/packages/core/src/gates-config.js'
import { gatePipeline } from '../scripts/gate-pipeline.mjs'
import { legacyAcceptance } from '../scripts/legacy-acceptance.mjs'
import { legacyFixture } from '../eval/legacy-acceptance-fixture.mjs'

const execute = promisify(execFile)
const actor = 'agent:fixture'
const find = (state, id) => state.work.find(row => row.id === id)
const token = () => randomBytes(8).toString('hex')
const baseline = await bundleEntry(resolve(import.meta.dirname, '../.baselines/einzbern/scripts/einzbern.mjs'))
assert.equal(createHash('sha256').update(baseline.code).digest('hex'), '60bc2a9c27600a6ca4dfef08ed89a580ec01f2d479590bfa05c8593f1da8f929')
const overlay = legacyAcceptance(gatePipeline(baseline.code))

async function scenario(t, options) {
  const f = await legacyFixture(t, options)
  const base = dirname(f.workspace)
  const env = { PATH: process.env.PATH, HOME: base, EINZBERN_HOME: process.env.EINZBERN_HOME }
  const local = (name, source) => {
    const path = join(base, name + '.mjs')
    writeFileSync(path, source)
    return path
  }
  const entry = process.env.GATE_PIPELINE_CLI ? resolve(process.env.GATE_PIPELINE_CLI) : local('overlay', overlay)
  const rollback = local('original', baseline.code)
  // Route only the two fault probes to the upstream crashAt seam in a
  // disposable test bundle. The normal candidate receives no test hook.
  function fault(point) {
    const call = 'crash("' + point + '", options.crashAt);'
    assert.equal(overlay.split(call).length, 2)
    return local(point, overlay.replace(call, 'crash("' + point + '", "' + point + '");'))
  }
  async function cli(command, args, { path = entry, as = actor } = {}) {
    const flags = [command, '--workspace', f.workspace, ...args]
    if (command !== 'work-show') flags.push('--at', f.at(), '--actor', as)
    let answer
    try {
      const result = await execute(process.execPath, [path, ...flags], { cwd: base, env, timeout: 20000, maxBuffer: 2_000_000 })
      answer = JSON.parse(result.stdout)
    } catch (error) {
      if (!error.stderr?.startsWith('{')) throw error
      answer = JSON.parse(error.stderr)
    }
    if (process.env.LEGACY_ACCEPTANCE_LOG) appendFileSync(process.env.LEGACY_ACCEPTANCE_LOG,
      JSON.stringify({ command, args, reasonCode: answer.reasonCode, ok: answer.ok, error: answer.error,
        head: answer.headEventHash, record: answer.record, readback: answer.readback, legacyAcceptance: answer.legacyAcceptance }) + '\n')
    return answer
  }
  const show = (id, options) => cli('work-show', ['--id', id], options)
  const move = ({ id, status, expectedRevision, summary }, options) => cli('work-transition',
    ['--id', id, '--status', status, '--expected-revision', String(expectedRevision), ...(summary ? ['--summary', summary] : [])], options)
  const batch = (members, options) => {
    const file = join(base, token() + '.json')
    writeFileSync(file, JSON.stringify({ schemaVersion: 'tcrn.work-batch.v1', members }))
    return cli('work-batch', ['--from-file', file], options)
  }
  async function authorize(reviews, { owner = 'owner:fixture', withdraws = [], linkedWorkIds = f.stories } = {}) {
    const externalKey = 'REVIEW-' + token().toUpperCase()
    const current = await validateWorkspace(f.workspace)
    const coexists = current.minutes.flatMap(m => m.decisions.map((_, i) => m.id + '#D' + (i + 1))).filter(ref => !withdraws.includes(ref))
    const done = await recordMinutes(f.workspace, { externalKey, title: 'Synthetic review ' + token(), summary: 'Independent fixture review',
      projectId: f.projectId, linkedWorkIds, decidedBy: [owner], occurredAt: f.at(), actorId: actor,
      decisions: reviews.map(review => typeof review === 'string' ? review : JSON.stringify(review)), coexists, withdraws })
    const minute = done.minutes.find(row => row.externalKey === externalKey)
    return reviews.map((_, i) => minute.id + '#D' + (i + 1))
  }
  const request = (id, reference, disposition = 'revalidated') => ({
    verb: 'work-transition', id, status: 'done', expectedRevision: find(f.state, id).revision,
    summary: 'legacy-acceptance ' + disposition + ' ' + reference,
  })
  async function review(id, disposition = 'revalidated') {
    const shown = await show(id)
    assert.equal(shown.record?.status, 'validated', JSON.stringify(shown).slice(0, 420))
    assert.equal(shown.record.closureReady, false)
    const { eligible, currentMissing, bindingDigest, codeVersion } = shown.legacyAcceptance
    assert(eligible)
    assert.equal(currentMissing.length, shown.content.evidence.length)
    assert.equal(codeVersion, f.candidate)
    return { schemaVersion: 'emx.legacy-acceptance.v1', workId: id, actorId: actor, disposition,
      signoff: f.signoff, codeVersion, bindingDigest, report: 'fixture:independent/' + token(),
      reason: disposition === 'terminated' ? 'Stop the new metadata requirement' : 'Compare retained metadata and bytes',
      evidence: disposition === 'terminated' ? [] : currentMissing.map(row => ({ ...row, codeVersion, outcome: 'satisfied',
        kind: 'machine', actual: 'Retained both fixture outputs including metadata.', locator: 'fixture:observed/' + token() })) }
  }
  return { ...f, rollback, fault, show, move, batch, authorize, request, review }
}

function rejected(answer, reason) {
  assert.equal(answer.ok, false, JSON.stringify(answer).slice(0, 500))
  assert.equal(answer.reasonCode, reason, JSON.stringify(answer).slice(0, 500))
}

test('actual CLI keeps validation history, rechecks a signed scope, recovers failed writes and closes the entire tree', async t => {
  const f = await scenario(t)
  const [one, ...others] = f.stories
  const third = find(f.state, f.epics[2])
  const closeThird = { verb: 'work-transition', id: third.id, status: 'done', expectedRevision: third.revision }
  const blocked = await f.move(closeThird)
  rejected(blocked, 'WORKSPACE_INPUT_INVALID')
  assert.match(blocked.error, /non-terminal/)
  const reviews = []
  for (const story of f.stories) reviews.push(await f.review(story))
  assert.equal(reviews.flatMap(item => item.evidence).length, 22)
  const references = await f.authorize(reviews)
  const [first, ...remaining] = f.stories.map((id, i) => f.request(id, references[i]))
  const signed = await validateWorkspace(f.workspace)
  const unchanged = async () => assert.equal((await validateWorkspace(f.workspace)).headEventHash, signed.headEventHash)
  rejected(await f.move(first, { path: f.rollback }), 'WORK_CONTENT_INCOMPLETE')
  rejected(await f.move({ ...first, summary: undefined }), 'WORK_CONTENT_INCOMPLETE')
  rejected(await f.move({ ...first, status: 'cancelled' }), 'INVALID_TRANSITION')
  rejected(await f.move(first, { as: 'agent:other' }), 'WORK_CONTENT_DECISION_REQUIRED')
  const refused = await f.batch([first, { ...remaining[0], summary: first.summary }, remaining[1]])
  rejected(refused, 'WORK_BATCH_REFUSED')
  assert.equal(JSON.parse(refused.error).failed.index, 1)
  rejected(await f.move(first, { path: f.fault('before-write') }), 'WORKSPACE_FAULT_INJECTED')
  await unchanged()
  const concurrent = await Promise.all([f.move(first), f.move(first)])
  assert.equal(concurrent.filter(result => result.record?.status === 'done').length, 1, JSON.stringify(concurrent).slice(0, 700))
  const conflict = concurrent.find(result => result.ok === false)
  assert(['WORKSPACE_INPUT_INVALID', 'WORKSPACE_LOCKED'].includes(conflict.reasonCode))
  const stale = await f.move(first)
  rejected(stale, 'WORKSPACE_INPUT_INVALID')
  assert.match(stale.error, /revision changed/)
  const afterOne = await validateWorkspace(f.workspace)
  assert.equal(afterOne.version, signed.version + 1)
  const interrupted = await f.batch(remaining.slice(0, 2), { path: f.fault('after-event-commit') })
  rejected(interrupted, 'WORKSPACE_FAULT_INJECTED')
  const partial = await validateWorkspace(f.workspace)
  assert.equal(partial.version, afterOne.version + 2)
  rejected(await f.batch(remaining.slice(0, 2)), 'WORK_BATCH_REFUSED')
  const finished = await f.batch(remaining.slice(2))
  assert.equal(finished.verifiedReadback, true, JSON.stringify(finished).slice(0, 600))
  const recovered = await validateWorkspace(f.workspace)
  assert.equal(recovered.version, afterOne.version + others.length)
  for (const id of f.stories) {
    const row = find(recovered, id)
    assert.equal(workflowStatus(row), 'done')
    assert.deepEqual(workContent(row), workContent(find(f.before, id)))
    assert.equal(row.revision, find(f.state, id).revision + 1)
    assert.equal(workAcceptanceProblems(recovered.work, row, { done: true }).length, workContent(row).evidence.length)
  }
  rejected(await f.batch(remaining), 'WORK_BATCH_REFUSED')
  assert.equal((await validateWorkspace(f.workspace)).headEventHash, recovered.headEventHash)
  const parentSteps = [closeThird]
  for (const id of [f.epics[0], f.epics[1], f.init]) {
    const row = find(recovered, id)
    const content = structuredClone(workContent(row))
    content.evidence = content.acceptance.map(a => ({ acceptanceId: a.id, acceptanceVersion: a.version, requirement: a.requirement,
      locator: 'fixture:parent/' + token(), codeVersion: f.candidate, actual: 'Observed both fixture outputs in the integrated review.',
      outcome: 'satisfied', kind: 'machine' }))
    parentSteps.push({ verb: 'work-annotate', id, expectedRevision: row.revision, content },
      { verb: 'work-transition', id, expectedRevision: row.revision + 1, status: 'validated', summary: 'Independent integrated verification' },
      { verb: 'work-transition', id, expectedRevision: row.revision + 2, status: 'done' })
  }
  const result = await f.batch(parentSteps)
  assert.equal(result.verifiedReadback, true, JSON.stringify(result).slice(0, 600))
  const final = await validateWorkspace(f.workspace)
  for (const row of final.work) assert.equal(workflowStatus(row), 'done')
  assert.equal(final.work.length, 10)
  assert.deepEqual(final.minutes, signed.minutes)
  assert.deepEqual(final.events.slice(0, signed.events.length), signed.events)
  assert.equal((await f.show(f.init, { path: f.rollback })).record.status, 'done')
  rejected(await f.move({ ...first, expectedRevision: find(final, one).revision, status: 'cancelled' }), 'INVALID_TRANSITION')
  t.diagnostic(JSON.stringify({ history: 22, fresh: 22, closed: final.work.length, concurrentConflict: conflict.reasonCode,
    beforeWrite: 'unchanged', afterCommit: 'read-back-before-retry', rollback: 'native-reader' }))
})

test('wrong authority, candidate or binding never passes and explicit termination records no current pass', async t => {
  const f = await scenario(t)
  const [id, pending] = f.stories
  const review = await f.review(id)
  const stop = await f.review(id, 'terminated')
  const mutate = changes => ({ ...review, ...changes })
  const first = review.evidence[0]
  const changed = changes => mutate({ evidence: [{ ...first, ...changes }, ...review.evidence.slice(1)] })
  const scopeDecision = workContent(find(f.state, f.init)).changeDecision
  const bad = [mutate({ signoff: undefined }), mutate({ signoff: scopeDecision }), mutate({ codeVersion: token() }), mutate({ bindingDigest: token() }),
    mutate({ evidence: [] }), changed({ outcome: 'failed' }), changed({ meaningDigest: '0'.repeat(64) }),
    changed({ locator: workContent(find(f.state, id)).evidence[0].locator }), changed({ actual: 'pass' })]
  const refs = await f.authorize([...bad, review, stop])
  const [notOwner] = await f.authorize([review], { owner: 'agent:other' })
  const revoked = refs.at(-2)
  await f.authorize(['Withdraw unresolved proposal'], { withdraws: [revoked] })
  const original = await validateWorkspace(f.workspace)
  const refuse = async (ref, reason) => rejected(await f.move(f.request(id, ref)), reason)
  for (const ref of [...refs.slice(0, 4), notOwner, revoked]) await refuse(ref, 'WORK_CONTENT_DECISION_REQUIRED')
  for (const ref of refs.slice(4, -2)) await refuse(ref, 'WORK_CONTENT_INCOMPLETE')
  assert.equal((await validateWorkspace(f.workspace)).headEventHash, original.headEventHash)
  const decision = f.request(id, refs.at(-1), 'terminated')
  const receipt = await f.move(decision)
  assert.equal(receipt.record?.status, 'done', JSON.stringify(receipt).slice(0, 500))
  const final = await validateWorkspace(f.workspace)
  const row = find(final, id)
  assert.deepEqual(workContent(row), workContent(find(f.before, id)))
  assert.equal(row.summary, decision.summary)
  assert.equal(workAcceptanceProblems(final.work, row, { done: true }).length, review.evidence.length)
  assert.equal(workflowStatus(find(final, pending)), 'validated')
  t.diagnostic(JSON.stringify({ terminated: 1, historical: review.evidence.length, currentPass: 0, remaining: 'pending' }))
})

test('a valid review cannot replace a required gate or a revoked original sign-off', async t => {
  const f = await scenario(t)
  const [id] = f.stories
  const [reference] = await f.authorize([await f.review(id)])
  const request = f.request(id, reference)
  const gate = { name: 'independent', configurationProjectId: f.projectId, actorId: actor }
  const gated = await setGate(f.workspace, { ...gate, occurredAt: f.at(),
    gate: { command: ['node', '--version'], root: '.', required: true, enabled: true, releaseOnly: false, covers: [id] } })
  const denied = await f.move(request)
  rejected(denied, 'GATES_PROJECT_UNKNOWN')
  rejected(await f.batch([request]), 'GATES_PROJECT_UNKNOWN')
  assert.equal((await validateWorkspace(f.workspace)).headEventHash, gated.headEventHash)
  await removeGate(f.workspace, { ...gate, occurredAt: f.at() })
  await f.authorize(['Withdraw previously recorded fixture sign-off'], { withdraws: [f.signoff] })
  const withdrawn = await validateWorkspace(f.workspace)
  rejected(await f.move(request), 'WORK_CONTENT_DECISION_REQUIRED')
  rejected(await f.batch([request]), 'WORK_BATCH_REFUSED')
  assert.equal((await validateWorkspace(f.workspace)).headEventHash, withdrawn.headEventHash)
  t.diagnostic(JSON.stringify({ gate: denied.reasonCode, withdrawn: 'rejected', historical: 'retained' }))
})

test('a later review of another work and candidate cannot replace a withdrawn sign-off in either disposition', async t => {
  const f = await scenario(t)
  const [id, other] = f.stories
  const [substitute] = await f.authorize([{ ...await f.review(other), codeVersion: token(), signoff: undefined }])
  const reviews = [await f.review(id), await f.review(id, 'terminated')]
  const refs = await f.authorize(reviews.map(review => ({ ...review, signoff: substitute })), { withdraws: [f.signoff] })
  const before = await validateWorkspace(f.workspace)
  for (const [index, ref] of refs.entries()) {
    const request = f.request(id, ref, reviews[index].disposition)
    const single = await f.move(request)
    rejected(single, 'WORK_CONTENT_DECISION_REQUIRED')
    assert.match(single.error, /first loss of evidence coverage/)
    const batch = await f.batch([request])
    rejected(batch, 'WORK_BATCH_REFUSED')
    const { failed } = JSON.parse(batch.error)
    assert.equal(failed.index, 0)
    assert.equal(failed.reasonCode, single.reasonCode)
    assert.equal((await f.show(id)).record.status, 'validated')
  }
  const after = await validateWorkspace(f.workspace)
  assert.equal(after.headEventHash, before.headEventHash)
  assert.deepEqual(after.work, before.work)
  t.diagnostic(JSON.stringify({ laterSubstitute: 'rejected', dispositions: reviews.map(review => review.disposition),
    writes: 0, status: workflowStatus(find(after, id)) }))
})

test('only the historical signing interval counts, even across unrelated edits and a second expansion', async t => {
  const f = await scenario(t, { expand: false })
  const [id, other] = f.stories
  const init = find(f.before, f.init)
  const scope = workContent(init)
  await annotateWork(f.workspace, { id: f.init, summary: 'Non-semantic project note', occurredAt: f.at() })
  const signoff = 'Accept the original synthetic result for ' + f.candidate
  const [unlinked] = await f.authorize([signoff], { linkedWorkIds: [other] })
  const [original, wrongWork, wrongCandidate, recheck, malformed] = await f.authorize([
    signoff, { workId: other, codeVersion: f.candidate }, { workId: id, codeVersion: token() },
    { schemaVersion: 'emx.legacy-acceptance.v1', workId: id, codeVersion: f.candidate }, '{"workId":'
  ])
  const [change] = await f.authorize(['Add another retained output'], { linkedWorkIds: [f.init] })
  const expand = (name, changeDecision) => annotateWork(f.workspace, { id: f.init, occurredAt: f.at(),
    content: { ...scope, scope: name, details: { ...scope.details, boundary: name }, changeDecision } })
  const boundary = await expand('Two retained outputs', change)
  const firstChange = boundary.events.at(-1).id
  const [late] = await f.authorize([signoff])
  const [next] = await f.authorize(['Add a third retained output'], { linkedWorkIds: [f.init] })
  await expand('Three retained outputs', next)
  const { legacyAcceptance } = await f.show(id)
  assert.equal(legacyAcceptance.scopeChangeEventId, firstChange)
  assert.equal(legacyAcceptance.scopeChangeDecision, change)
  const review = await f.review(id, 'terminated')
  const substitutes = [unlinked, wrongWork, wrongCandidate, recheck, malformed, change, late]
  const [valid, ...invalid] = await f.authorize([original, ...substitutes].map(ref => ({ ...review, signoff: ref })))
  const authorized = await validateWorkspace(f.workspace)
  for (const reference of invalid)
    rejected(await f.move(f.request(id, reference, 'terminated')), 'WORK_CONTENT_DECISION_REQUIRED')
  assert.equal((await validateWorkspace(f.workspace)).headEventHash, authorized.headEventHash)
  assert.equal((await f.move(f.request(id, valid, 'terminated'))).record.status, 'done')
  const settled = await validateWorkspace(f.workspace)
  assert.deepEqual(workContent(find(settled, id)), workContent(find(f.before, id)))
  assert.deepEqual(settled.events.slice(0, authorized.events.length), authorized.events)
  t.diagnostic(JSON.stringify({ firstChange, unrelatedEdit: 'allowed', original: 'accepted', rejected: invalid.length,
    expansions: 2, newPass: 0 }))
})

test('a machine sign-off must assert acceptance unambiguously in both the single and batch paths', async t => {
  const f = await scenario(t, { expand: false })
  const [id, other] = f.stories
  const signoff = workId => ({ schemaVersion: 'emx.legacy-signoff.v1', workId, codeVersion: f.candidate,
    disposition: 'accepted', approved: true, outcome: 'satisfied' })
  const yes = signoff(id)
  const duplicate = name => '{"' + name + '":false,' + JSON.stringify(yes).slice(1)
  const originals = {
    rejected: { workId: id, codeVersion: f.candidate, disposition: 'rejected', approved: false, outcome: 'failed' },
    noVerdict: { workId: id, codeVersion: f.candidate },
    noSchema: { ...yes, schemaVersion: undefined },
    unknownSchema: { ...yes, schemaVersion: 'emx.legacy-signoff.v2' },
    incrementalReview: { ...yes, schemaVersion: 'emx.legacy-acceptance.v1' },
    wrongWork: { ...yes, workId: other },
    wrongCandidate: { ...yes, codeVersion: token() },
    missingOutcome: { ...yes, outcome: undefined },
    conflictDisposition: { ...yes, disposition: 'rejected' },
    conflictApproval: { ...yes, approved: false },
    conflictOutcome: { ...yes, outcome: 'failed' },
    unknownDisposition: { ...yes, disposition: 'deferred' },
    stringApproval: { ...yes, approved: 'true' },
    additionalVeto: { ...yes, veto: true },
    unknownField: { ...yes, extra: 'unexpected' },
    duplicateKey: duplicate('approved'),
    escapedDuplicateKey: duplicate('\\u0061pproved'),
    array: [yes], scalar: false, nullValue: null, encodedObject: JSON.stringify(JSON.stringify(yes)),
  }
  // A second, genuine narrative sign-off lets the test withdraw the initial
  // fixture decision without editing its text or changing any prior event.
  const [plain, ...refs] = await f.authorize(['Accepted the original fixture result for ' + f.candidate,
    ...f.stories.slice(0, 4).map(signoff), ...Object.values(originals)])
  const [changeDecision] = await f.authorize(['Include the additional fixture output'], { linkedWorkIds: [f.init] })
  const scope = workContent(find(f.before, f.init))
  await annotateWork(f.workspace, { id: f.init, occurredAt: f.at(), content: { ...scope, scope: 'Two outputs',
    details: { ...scope.details, boundary: 'Include metadata' }, changeDecision } })
  const normal = []
  for (const [index, workId] of f.stories.entries()) {
    const mode = index % 2 ? 'revalidated' : 'terminated'
    normal.push({ ...await f.review(workId, mode), signoff: index < 4 ? refs[index] : plain })
  }
  const stop = normal[0], recheck = { ...await f.review(id), signoff: refs[0] }
  const invalid = Object.keys(originals).map((name, index) => {
    const proposal = index % 2 ? recheck : stop
    return { name, mode: proposal.disposition, value: { ...proposal, signoff: refs[4 + index] } }
  })
  invalid.push(
    { name: 'rejectedRecheck', mode: 'revalidated', value: { ...recheck, signoff: refs[4] } },
    { name: 'currentVeto', mode: 'terminated', value: { ...stop, approved: false } },
    { name: 'unknownCurrentField', mode: 'revalidated', value: { ...recheck, extra: true } },
    { name: 'duplicateCurrentField', mode: 'terminated',
      value: '{"\\u0064isposition":"revalidated",' + JSON.stringify(stop).slice(1) },
    { name: 'duplicateObservation', mode: 'revalidated', value: JSON.stringify(recheck).replace('"outcome":"satisfied"',
      '"outcome":"failed","\\u006futcome":"satisfied"') })
  const decisions = await f.authorize([...normal, ...invalid.map(item => item.value)], { withdraws: [f.signoff] })
  const approved = normal.map((row, i) => f.request(row.workId, decisions[i], row.disposition))
  const before = await validateWorkspace(f.workspace)
  for (const [i, item] of invalid.entries()) {
    const request = f.request(id, decisions[normal.length + i], item.mode)
    const denied = await f.move(request)
    rejected(denied, 'WORK_CONTENT_DECISION_REQUIRED')
    if (/duplicate/i.test(item.name)) assert.match(denied.error, /duplicate fields/)
    if (item.name === 'unknownCurrentField') assert.match(denied.error, /unknown or incomplete/)
    const batch = await f.batch([approved[1], request])
    rejected(batch, 'WORK_BATCH_REFUSED')
    const { failed } = JSON.parse(batch.error)
    assert.equal(failed.index, 1, item.name)
    assert.equal(failed.reasonCode, denied.reasonCode, item.name)
  }
  const unchanged = await validateWorkspace(f.workspace)
  assert.equal(unchanged.headEventHash, before.headEventHash)
  assert.deepEqual(unchanged.work, before.work)
  for (const request of approved.slice(0, 2)) assert.equal((await f.move(request)).record.status, 'done')
  assert.equal((await f.batch(approved.slice(2))).verifiedReadback, true)
  const after = await validateWorkspace(f.workspace)
  assert.equal(after.version, before.version + approved.length)
  assert.deepEqual(after.events.slice(0, before.events.length), before.events)
  assert.deepEqual(after.minutes, before.minutes)
  for (const request of approved) {
    const row = find(after, request.id)
    assert.equal(workflowStatus(row), 'done')
    assert.equal(row.summary, request.summary)
    assert.deepEqual(workContent(row), workContent(find(f.before, request.id)))
  }
  t.diagnostic(JSON.stringify({ refusedSingleAndBatch: invalid.map(item => item.name), invalidEvents: 0,
    accepted: { structured: 4, plain: 2 }, modes: ['terminated', 'revalidated'], historicalMinutes: 'retained' }))
})
