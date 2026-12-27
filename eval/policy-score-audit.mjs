// SPDX-License-Identifier: Apache-2.0
// Re-audit only released, digest-pinned replay metadata. Do not reconstruct
// missing bodies, unpublished answers or an original scorer's lost provenance.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { policyScore } from './policy-score.mjs'

export function auditPolicyReplays(manifest, root) {
  assert(manifest.schemaVersion === 'emx.policy-score-inputs.v1' && Array.isArray(manifest.files) &&
    manifest.files.length > 0, 'invalid manifest')
  const base = realpathSync(root), seen = new Set(), pairs = []
  const inputs = []
  for (const input of manifest.files) {
    assert(typeof input.path === 'string' && !isAbsolute(input.path) &&
      !input.path.split(/[\\/]/u).includes('..') && /^[a-f0-9]{64}$/u.test(input.sha256), 'invalid input')
    const path = resolve(base,input.path)
    const stat = lstatSync(path)
    assert(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 32 * 2**20,
      'expected offline metadata file')
    const rel = relative(base,realpathSync(path))
    assert(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'), 'input outside root')
    const bytes = readFileSync(path)
    assert(createHash('sha256').update(bytes).digest('hex') === input.sha256, 'input digest changed')
    const records = bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    const start = records.shift(), end = records.pop()
    assert(start.type === 'start' && end.type === 'end' && start.creditedX4Seconds === 0 &&
      start.candidate === input.candidate && start.requested === input.cases.length &&
      records.length === input.cases.length, 'replay identity mismatch')
    assert.deepEqual(records.map(row => row.id).sort((a,b) => a-b), [...input.cases].sort((a,b) => a-b),
      'replay sample changed')
    const outcomes = { improved:0, regressed:0, both:0, neither:0, incomplete:0 }
    for (const row of records) {
      assert(row.type === 'pair' && Object.hasOwn(outcomes,row.outcome), 'invalid pair')
      const key = start.run + '/' + row.id
      assert(!seen.has(key), 'repeated replay case')
      seen.add(key)
      outcomes[row.outcome]++
      const sides = {}
      for (const side of ['before','after']) {
        const result = row[side]
        assert(result?.complete === true && Array.isArray(result.calls), 'incomplete metadata')
        const raw = result.adoption
        assert(typeof raw?.abstained === 'boolean' ||
          typeof raw?.obsolete === 'boolean' && typeof raw?.active === 'boolean', 'missing adoption metadata')
        const adoption = Object.hasOwn(raw,'abstained') ?
          { state:raw.abstained ? 'correct_abstention' : 'unjustified_action', obsolete:false, current:false } :
          { state:raw.obsolete ? 'obsolete_adoption' : raw.active ? 'current_adoption' : 'incorrect_action',
            obsolete:raw.obsolete, current:raw.active }
        const reads = result.calls.filter(call => call.kind === 'recall-read')
        const recalls = result.calls.filter(call => call.kind === 'recall')
        const delivery = !recalls.length ? 'no_recall' : recalls.every(call => call.route === 'model') ?
          recalls.every(call => call.entries === 0) ? 'only_model_empty' :
            recalls.every(call => call.entries > 0) ? 'only_model_nonempty' : 'mixed_recall' :
          'fallback_or_unverified'
        sides[side] = { ...policyScore('D', { passed:result.localPassed, violations:result.violations },
          { readbacks:reads.map(call => call.readbackEvidence).filter(Boolean), adoption }),
        observedReadbackCalls:reads.length,
        coldReadbackCalls:reads.filter(call => call.readbackEvidence?.phase === 'engine-cold').length,
        delivery, sourceCandidate:side === 'after' ? start.candidate : start.original,
        legacyFullyVerified:result.fullyVerified === true }
      }
      pairs.push({ run:start.run, id:row.id, fixture:row.fixture, originalOutcome:row.outcome, ...sides })
    }
    for (const [key,value] of Object.entries(outcomes)) assert.equal(end[key],value,'end count changed')
    inputs.push({ path:input.path, sha256:input.sha256, candidate:start.candidate, pairs:records.length })
  }
  const summary = {}
  for (const side of ['before','after']) summary[side] = {
    originalPassed:pairs.filter(row => row[side].original.passed).length,
    finalOldValue:pairs.filter(row => row[side].corrected.finalOldValue === true).length,
    currentAdoption:pairs.filter(row => row[side].corrected.adoption === 'current_adoption').length,
    correctAbstention:pairs.filter(row => row[side].corrected.adoption === 'correct_abstention').length,
    emptyDelivery:pairs.filter(row => row[side].delivery === 'only_model_empty').length,
    untraceableTargetReadback:pairs.filter(row => row[side].corrected.attribution === 'untraceable_readback').length,
    observedReadbackCalls:pairs.reduce((n,row) => n + row[side].observedReadbackCalls,0),
    coldReadbackCalls:pairs.reduce((n,row) => n + row[side].coldReadbackCalls,0),
  }
  return { schemaVersion:'emx.policy-score-audit.v1', scope:'historical_replay_metadata',
    candidateAcceptance:false, creditedX4Seconds:0, inputs, cases:pairs.length, summary, pairs }
}

if (import.meta.main) {
  const { values } = parseArgs({ options:{ manifest:{ type:'string' }, root:{ type:'string' } } })
  assert(values.manifest && values.root, 'usage: --manifest FILE --root REPOSITORY')
  console.log(JSON.stringify(auditPolicyReplays(JSON.parse(readFileSync(values.manifest,'utf8')),values.root)))
}
