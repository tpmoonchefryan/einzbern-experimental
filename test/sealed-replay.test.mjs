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
  const identity = { runId, seq:11, seqId:'ckpt-000011', queueCursor:2, kind:'hourly',
    reason:'phase_complete_final', createdAtUtc:'2000-01-02T00:01:00Z', ...patch.shared }
  const state = { ...identity, schemaVersion:'emx.checkpoint.v1', mode:'formal-24h',
    controllerRevision:'x3-r1-ctrl-v2', revision:'X3-r1', masterSeed:20261230,
    candidateEngineSha256:engineHash, candidateEngineCommit:'ec08cb5e456795ffbb9b746f782db36d6a6435b2',
    kitTarSha256:kitHash, completedCaseIds:[0,1], peakActiveInits:2, drainReason:null,
    formalStartedAtUtc:'2000-01-01T00:00:00Z', ...patch.state }
  const rows = []
  for (const id of [0,1]) {
    rows.push({ type:'plan', case:id, seed:9, fixture:sha('mock'+id) })
    for (const arm of ['A','B','C','D']) {
      if (patch.missing === arm && id === 1) continue
      const miss = id === 0 && arm === 'D'
      if (arm !== 'A' && !miss) rows.push({ type:'request', arm, case:id, slot:'R',
        route:({ B:'baseline', C:'native', D:'model' })[arm], trace:sha(arm+id), head:sha('ok'), ms:2 })
      rows.push({ type:'end', case:id, arm, tokens:0, rework:0, evidence:sha('end'+arm+id), passed:!miss, violations:[] })
    }
  }
  const report = await scoreTrial(rows)
  const trialSha = save('trial.jsonl', rows.map(x=>JSON.stringify(x)).join('\n') + '\n')
  const sums = Object.entries({ 'state.json':state, 'coverage.json':{ completedCases:2, peakActiveInits:2 },
    'trial-summary.json':patch.badReport ? {} : report }).map(([k,v])=>save(k,v)+'  '+k+'\n').join('')
  const markerSha = save('COMMITTED.json', { ...identity, schemaVersion:'emx.checkpoint-commit.v1',
    sha256SumsDigest:save('SHA256SUMS', sums), completedCasesCount:2, committedAtUtc:'2000-01-02T00:02:00Z',
    relativePath:join('03-checkpoints',runId,'hourly',identity.seqId) })
  return { directory:temp.path, runId, markerSha, trialSha }
}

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
