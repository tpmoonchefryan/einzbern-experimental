// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { scoreTrial } from '../eval/trial.mjs'
import { engineHash, kitHash, matchScenario, readSealed, sha } from '../eval/replay-evidence.mjs'
import { headVerdict } from '../eval/sealed-replay.mjs'

// Mock digests only. Never instantiate the formal generator in this test.
async function exportMock(t, patch = {}) {
  const temp = mkdtempDisposableSync('/tmp/emx-lab-mock-')
  t.after(() => temp.remove())
  const save = (name, content) => {
    const data = typeof content === 'string' ? content : JSON.stringify(content)
    writeFileSync(join(temp.path, name), data)
    return sha(data)
  }
  const runId = 'formal24h-x3-r1-mock'
  const offset = patch.offset ?? 0, interrupted = Boolean(patch.interrupted)
  const identity = { runId, seq:11, seqId:'ckpt-000011', queueCursor:offset+2, kind:'hourly',
    reason:interrupted ? 'graceful_drain_final:SIGTERM_graceful_drain' : 'phase_complete_final',
    createdAtUtc:'2000-01-02T00:01:00Z', ...patch.shared }
  const state = { ...identity, schemaVersion:'emx.checkpoint.v1', mode:'formal-24h',
    controllerRevision:'x3-r1-ctrl-v2', revision:'X3-r1', masterSeed:20261230,
    candidateEngineSha256:engineHash, candidateEngineCommit:'ec08cb5e456795ffbb9b746f782db36d6a6435b2',
    kitTarSha256:kitHash, completedCaseIds:[offset,offset+1], peakActiveInits:2,
    drainReason:interrupted ? 'SIGTERM_graceful_drain' : null,
    formalStartedAtUtc:interrupted ? '2000-01-01T23:00:00Z' : '2000-01-01T00:00:00Z',
    firstSampleStartedAtUtc:'2000-01-01T23:00:01Z', firstSampleCompletedAtUtc:'2000-01-01T23:02:09Z', ...patch.state }
  const rows = []
  for (const id of [offset,offset+1]) {
    rows.push({ type:'plan', case:id, seed:9, fixture:sha('mock'+id) })
    for (const arm of ['A','B','C','D']) {
      if (patch.missing === arm && id === offset+1) continue
      const miss = id === offset && arm === 'D'
      if (arm !== 'A' && !miss) rows.push({ type:'request', arm, case:id, slot:'R',
        route:({ B:'baseline', C:'native', D:'model' })[arm], trace:sha(arm+id), head:sha('ok'), ms:2 })
      rows.push({ type:'end', case:id, arm, tokens:0, rework:0, evidence:sha('end'+arm+id),
        passed:!miss || patch.claimPass===true, violations:[] })
    }
  }
  const report = await scoreTrial(rows)
  const trialSha = save('trial.jsonl', rows.map(x=>JSON.stringify(x)).join('\n') + '\n')
  const sums = Object.entries({ 'state.json':state, 'coverage.json':{ completedCases:2, peakActiveInits:2 },
    'trial-summary.json':patch.badReport ? {} : report }).map(([k,v])=>save(k,v)+'  '+k+'\n').join('')
  const markerSha = save('COMMITTED.json', { ...identity, schemaVersion:'emx.checkpoint-commit.v1',
    sha256SumsDigest:save('SHA256SUMS', sums), completedCasesCount:2, committedAtUtc:'2000-01-02T00:02:00Z',
    relativePath:join('03-checkpoints',runId,'hourly',identity.seqId) })
  const args = { directory:temp.path, runId, markerSha, trialSha }
  if (interrupted) {
    const markers = [...Array.from({length:10},(_,i)=>sha('checkpoint'+i)),markerSha]
    const finalStatus = save('status-live-final.json',{ runId, mode:state.mode, phase:'completed',
      controllerRevision:state.controllerRevision, completedCases:2, activeInits:0, nextCaseCursor:offset+2,
      utc:'2000-01-02T00:03:00Z', persistence:{ pendingCheckpoints:0, unsyncedBytes:0,
        lastVerifiedDriveSyncAt:'2000-01-02T00:02:00Z' }, ...patch.status })
    args.interruptionSha = save('interruption.json', { schema:'emx.replay.interrupted.v1', status:'interrupted',
      runId, offset, marker:markerSha, trial:trialSha, naturalCompletion:false, creditedX4Seconds:0,
      writersStopped:true, activeInits:0, queueDisposition:'empty', restorePoint:identity.seqId, completed:2,
      cursor:offset+2, markers, chain:sha(Buffer.from(markers.join(''),'hex')), archive:sha('archive'),
      statement:sha('statement'), finalStatus, pendingSync:save('pending-sync-final.json',patch.pending??[]),
      restores:['B','C','D'].map(arm=>({label:'shared-'+arm,verified:'SNAPSHOT_VERIFIED',files:4,head:sha(arm)})),
      ...patch.receipt })
  }
  return args
}

test('explicitly pinned interruption replay keeps segment offsets and never grants 24h credit', async t => {
  for (const offset of [0,57]) {
    const args = await exportMock(t,{interrupted:true,offset,claimPass:true})
    const report = await readSealed(args)
    assert(report.interrupted)
    assert.equal(report.offset, offset)
    assert.deepEqual(report.rows.map(r=>r.id), [offset])
    for (const interruptionSha of [undefined, '', sha('unrelated')])
      await assert.rejects(readSealed({ ...args, interruptionSha }))
    writeFileSync(join(args.directory,'status-live-final.json'),'{}')
    await assert.rejects(readSealed(args))
  }
  const natural = await exportMock(t)
  await assert.rejects(readSealed({ ...natural, interruptionSha:sha('unrelated') }))
})

test('interruption evidence cannot waive head, schedule, chain, queue or proof checks', async t => {
  const invalid = [
    ...[{ writersStopped:false }, { naturalCompletion:true }, { creditedX4Seconds:1 }, { activeInits:1 },
      { queueDisposition:'lost_with_vm' }, { restorePoint:'ckpt-000010' }, { chain:sha('other') },
      { trial:sha('other') }, { marker:sha('other') }, { markers:[] }, { offset:0 }, { restores:[] },
      { runId:'formal24h-x3-r1-other' }, { statement:'' }].map(receipt=>({receipt})),
    { status:{ activeInits:1 } }, { status:{ nextCaseCursor:58 } }, { pending:[1] },
    { state:{ completedCaseIds:[56,57] } }, { state:{ drainReason:null } },
    { state:{ firstSampleStartedAtUtc:'2000-01-01T20:00:00Z' } }, { missing:'D' }, { badReport:true },
  ]
  for (const patch of invalid)
    await assert.rejects(readSealed(await exportMock(t, { interrupted:true, offset:57, ...patch })))
})

test('only sealed D failures are admitted, including missing engine proof with a complete end row', async t => {
  const data = await readSealed(await exportMock(t))
  assert.equal(data.count, 2)
  assert.deepEqual(data.rows.map(r=>r.id), [0])
  const row = data.rows[0]
  const mock = () => ({ caseId:0, seed:9, fixtureHash:sha('mock0') })
  assert.deepEqual(matchScenario(mock, 1, row), mock())
  for (const patch of [{ seed:8 }, { fixture:sha('wrong') }, { id:1 }])
    assert.throws(() => matchScenario(mock, 1, { ...row, ...patch }))
})

test('fail closed before replay on incomplete or modified evidence, mixed runs, links and wrong versions', async t => {
  for (const patch of [{ shared:{ reason:'hourly' } }, { shared:{ reason:'graceful_drain_final:owner' } },
    { state:{ controllerRevision:'v3' } }, { state:{ kitTarSha256:sha('other') } }, { state:{ masterSeed:0 } },
    { state:{ candidateEngineSha256:sha('other') } }, { state:{ completedCaseIds:[0,0] } },
    { state:{ formalStartedAtUtc:'2000-01-01T23:00:00Z' } }, { missing:'B' }, { badReport:true }]) {
    await assert.rejects(readSealed(await exportMock(t, patch)))
  }
  const args = await exportMock(t)
  for (const patch of [{ runId:'formal24h-x3-r1-other' }, { markerSha:sha('other') }, { trialSha:sha('other') }])
    await assert.rejects(readSealed({ ...args, ...patch }))
  for (const file of ['state.json','trial-summary.json','coverage.json','SHA256SUMS']) {
    const copy = await exportMock(t)
    writeFileSync(join(copy.directory,file),'{}')
    await assert.rejects(readSealed(copy))
  }
  const trial = join(args.directory, 'trial.jsonl')
  unlinkSync(trial)
  symlinkSync(join(args.directory, 'state.json'),trial)
  await assert.rejects(readSealed(args), /offline file/)
})

test('two independent heads and both returned heads are required for verified W', () => {
  const a = sha('a'), b = sha('b'), c = sha('c')
  assert.equal(headVerdict(a,a,a,a),'verified')
  assert.equal(headVerdict(a,a,c,c),'mismatch')
  assert.equal(headVerdict(a,a,a,c),'mismatch')
  for (const returned of [b,c]) assert.equal(headVerdict(a,b,returned,returned),'changed')
  for (const v of [[null,a,a,a],[a,null,a,a],[null,null,a,a],[a,a,a,null],[a,a,undefined,a]])
    assert.equal(headVerdict(...v),'unverified')
})
