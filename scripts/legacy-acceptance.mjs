// SPDX-License-Identifier: Apache-2.0
// This factory is embedded in the pinned CLI's workspace module. All admission,
// history, content and decision readers are the ones in that same bundle.
export function legacyReview({ protocol, content, workflow, gates, acceptance, resolveWorkRecord, assertContentDecision }) {
  const { canonicalSha256: digest } = protocol
  const { WORK_CONTENT_KEY, workContent, contentFail } = content
  const { workflowStatus } = workflow
  const { workAcceptanceProblems, workAcceptanceMeaningDigest } = acceptance
  const text = value => typeof value === 'string' && Boolean(value.trim())
  const refused = message => contentFail('WORK_CONTENT_DECISION_REQUIRED', message)
  const incomplete = message => contentFail('WORK_CONTENT_INCOMPLETE', message)

  // Only the ancestor scope and details can be rolled back for this
  // comparison. Changed requirements, criteria and sources stay live.
  function coveredOriginally(ancestry, record, snapshot) {
    const original = ancestry.map(item => {
      if (item.id === record.id) return item
      const now = workContent(item)
      const prior = workContent(snapshot.get(item.id))
      if (!now || !prior) return item
      const value = { ...now, scope: prior.scope, details: prior.details }
      return { ...item, extensions: { ...item.extensions, [WORK_CONTENT_KEY]: { required: false, value } } }
    })
    return workAcceptanceProblems(original, record, { done: true }).length === 0
  }

  // Replay the original validation and close the sign-off window at the
  // first ancestor edit which invalidates its evidence. Subsequent changes
  // (even a temporary restoration) cannot give a later decision that role.
  function history(state, record, lineage) {
    const snapshot = new Map()
    let validated
    for (const event of state.events) {
      const { operation, record: raw } = event.payload ?? {}
      if (!lineage.has(raw?.id) || !['work.created', 'work.updated', 'work.annotated', 'work.deleted'].includes(operation))
        continue
      const previous = snapshot.get(raw.id)
      const row = resolveWorkRecord(raw, previous, 'WORKSPACE_EVENT_CORRUPT')
      snapshot.set(row.id, row)
      if (validated) {
        if (row.tombstone || row.projectId !== record.projectId || row.parentId !== previous?.parentId) return null
        if (row.id === record.id) {
          if (workflowStatus(row) !== 'validated' || digest(workContent(row)) !== digest(workContent(record))) return null
          continue
        }
        const work = [...snapshot.values()]
        const historical = snapshot.get(record.id)
        const problems = workAcceptanceProblems(work, historical, { done: true })
        if (!problems.length) continue
        if (!coveredOriginally(work, historical, validated.snapshot)) return null
        return { ...validated, scopeChangeEventId: event.id, changeDecision: workContent(row)?.changeDecision }
      }
      if (row.id !== record.id || operation !== 'work.updated' || workflowStatus(row) !== 'validated') continue
      if (!previous || workflowStatus(previous) !== 'pending-validate' || !text(row.summary) ||
          snapshot.size !== lineage.size || digest(workContent(row)) !== digest(workContent(record))) return null
      const work = [...snapshot.values()]
      if (work.some(item => item.tombstone || item.projectId !== record.projectId ||
          item.parentId !== state.work.find(current => current.id === item.id)?.parentId) ||
          gates.workAncestorIds(work, row.id).length + 1 !== lineage.size ||
          workAcceptanceProblems(work, row, { done: true }).length) return null
      validated = { eventId: event.id, revision: row.revision, snapshot: new Map(snapshot) }
    }
    return null
  }

  function inspect(state, record) {
    if (record.tombstone || workflowStatus(record) !== 'validated') return null
    const body = workContent(record)
    if (!body?.completion || !body.evidence.length) return null
    const issues = gates.workContentAdmissionProblems(state, record, 'done')
    const missing = body.acceptance.filter(row => issues.includes('acceptance:' + row.id + ':evidence:missing'))
    if (!missing.length) return null
    const lineage = new Set([record.id, ...gates.workAncestorIds(state.work, record.id)])
    const previous = history(state, record, lineage)
    const current = missing.map(row => ({
      acceptanceId: row.id, acceptanceVersion: row.version, requirement: row.requirement,
      meaningDigest: workAcceptanceMeaningDigest(state.work, record, row.id),
    }))
    const pending = { disposition: 'pending', currentMissing: current, codeVersion: body.completion.codeVersion }
    if (!previous || issues.length !== missing.length) return { ...pending, eligible: false, issues }

    const ancestry = state.work.filter(item => lineage.has(item.id))
    if (!coveredOriginally(ancestry, record, previous.snapshot))
      return { ...pending, eligible: false, issues }

    const binding = {
      libraryId: state.metadata.workspaceId, projectId: record.projectId, workId: record.id,
      revision: record.revision, historicalEventId: previous.eventId, historicalRevision: previous.revision,
      scopeChangeEventId: previous.scopeChangeEventId, historicalEvidenceDigest: digest(body.evidence), currentMissing: current,
      ancestry: ancestry.map(row => ({ id: row.id, revision: row.revision, scopeDigest: row.scopeDigest })),
    }
    return { ...pending, eligible: true, historicalEventId: previous.eventId, historicalRevision: previous.revision,
      scopeChangeEventId: previous.scopeChangeEventId, scopeChangeDecision: previous.changeDecision ?? null,
      historicalEvidenceDigest: binding.historicalEvidenceDigest, bindingDigest: digest(binding) }
  }

  function ownerDecision(state, record, ref, links) {
    if (typeof ref !== 'string') refused('A current, linked Owner decision is required.')
    assertContentDecision(state, ref, record.projectId)
    const [id, number] = ref.split('#D')
    const event = state.events.findIndex(entry => entry.payload?.operation === 'minutes.recorded' && entry.payload.record?.id === id)
    if (event < 0) refused('The original decision event is unavailable.')
    const original = state.events[event].payload.record
    const decision = original.decisions[Number(number) - 1]
    if (original.projectId !== record.projectId || !original.decidedBy.some(actor => actor.startsWith('owner:')) ||
        !original.linkedWorkIds.some(workId => links.includes(workId)) ||
        !text(decision) || decision !== state.minutes.find(row => row.id === id).decisions[Number(number) - 1])
      refused('The original Owner decision does not cover this work.')
    return { event, text: decision }
  }

  // Keep ordinary historical prose for the Owner's explicit attestation.
  // Never reinterpret malformed objects, arrays or JSON scalars as prose.
  function decisionFields(raw, fields, allowProse = false) {
    const source = raw.trim()
    let document, count = 0
    try {
      document = JSON.parse(source, (_, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) count += Object.keys(value).length
        return value
      })
    } catch (error) {
      if (allowProse && error instanceof SyntaxError && !/^[{["]/u.test(source) && !/\{\s*"/u.test(source)) return null
      refused('Malformed Owner decision.')
    }
    if (!document || typeof document !== 'object' || Array.isArray(document) ||
        Object.keys(document).length !== fields.length || fields.some(field => !Object.hasOwn(document, field)))
      refused('The Owner decision has an unknown or incomplete field set.')
    // JSON.parse keeps only the last duplicate. Each colon outside a string
    // in valid JSON denotes one member, including those in nested evidence.
    if (source.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length !== count + 1)
      refused('The Owner decision contains duplicate fields.')
    return document
  }

  function originalSignoff(state, record, review, reference, authorization, ancestors) {
    const signoff = ownerDecision(state, record, reference, [record.id, ...ancestors])
    const validated = state.events.findIndex(event => event.id === review.historicalEventId)
    const changed = state.events.findIndex(event => event.id === review.scopeChangeEventId)
    if (validated < 0 || signoff.event <= validated || signoff.event >= changed || changed >= authorization.event)
      refused('The original sign-off must follow historical validation and precede the first loss of evidence coverage.')
    if (reference === review.scopeChangeDecision) refused('A scope change cannot serve as the original sign-off.')
    const acceptance = {
      schemaVersion: 'emx.legacy-signoff.v1', workId: record.id, codeVersion: review.codeVersion,
      disposition: 'accepted', approved: true, outcome: 'satisfied',
    }
    const fields = Object.keys(acceptance)
    const original = decisionFields(signoff.text, fields, true)
    if (original && fields.some(key => original[key] !== acceptance[key]))
      refused('Historical acceptance must explicitly approve this work and candidate.')
  }

  function admit(state, record, input) {
    const match = /^legacy-acceptance (revalidated|terminated) (minutes:[0-9a-f]{24}#D[1-9][0-9]*)$/u.exec(input.summary)
    if (!match || !text(input.actorId) || input.expectedRevision !== record.revision)
      refused('Specify the authorized actor, exact revision, disposition and current Owner decision.')
    protocol.assertProtocolId(input.actorId)
    const review = inspect(state, record)
    if (!review?.eligible) incomplete('The original validation and the ancestor-only scope change must both be verifiable.')
    const [, disposition, ref] = match
    const authorization = ownerDecision(state, record, ref, [record.id])
    const decision = decisionFields(authorization.text, [
      'schemaVersion', 'workId', 'codeVersion', 'actorId', 'disposition', 'signoff', 'bindingDigest', 'reason', 'report', 'evidence',
    ])
    if (decision?.schemaVersion !== 'emx.legacy-acceptance.v1' || decision.workId !== record.id ||
        decision.bindingDigest !== review.bindingDigest || decision.codeVersion !== review.codeVersion ||
        decision.actorId !== input.actorId || decision.disposition !== disposition || !text(decision.report) ||
        !text(decision.reason) || !Array.isArray(decision.evidence))
      refused('The decision must authorize this actor, candidate, work revision, scope and disposition.')
    const ancestors = gates.workAncestorIds(state.work, record.id)
    originalSignoff(state, record, review, decision.signoff, authorization, ancestors)
    for (const ancestor of state.work.filter(row => ancestors.includes(row.id))) {
      const source = workContent(ancestor)?.changeDecision
      if (source === decision.signoff) refused('A scope change cannot serve as the original sign-off.')
      if (source) assertContentDecision(state, source, record.projectId)
    }
    if (disposition === 'terminated') {
      if (decision.evidence.length) refused('Terminating the additional scope cannot create a passing observation.')
      return
    }
    const body = workContent(record)
    const required = new Map(review.currentMissing.map(row => [row.acceptanceId, row]))
    for (const entry of decision.evidence) {
      const expected = required.get(entry?.acceptanceId)
      if (!expected || entry.meaningDigest !== expected.meaningDigest || entry.codeVersion !== review.codeVersion ||
          entry.outcome !== 'satisfied' || !text(entry.locator) || body.evidence.some(old => old.locator.trim() === entry.locator.trim()))
        incomplete('Every missing criterion requires a fresh observation bound to this candidate and scope.')
      required.delete(entry.acceptanceId)
    }
    if (required.size) incomplete('Missing current observations for ' + [...required.keys()].join(', '))
    // Supplemental observations remain in their immutable decision. Only
    // admission sees the union. No historical body or evidence is rewritten.
    const value = content.validateWorkContent({ ...body, evidence: [...body.evidence, ...decision.evidence] })
    const projected = { ...record, extensions: { ...record.extensions, [WORK_CONTENT_KEY]: { required: false, value } } }
    gates.assertWorkContentAdmission(state, projected, 'done')
  }

  return { inspect, admit }
}

export function legacyAcceptance(source) {
  function patch(anchor, replacement) {
    if (source.split(anchor).length !== 2) throw Error('unexpected legacy acceptance baseline: ' + anchor.slice(0, 72))
    source = source.replace(anchor, () => replacement)
  }
  const admission = 'function assertTransitionAdmission(state, input, validating = false, finalizing = false) {'
  patch(admission, `const legacyReview = (${legacyReview.toString()})({
    protocol: index_js_1, content: work_content_js_1, workflow: work_validation_js_1,
    gates: work_gates_js_1, acceptance: work_acceptance_js_1, resolveWorkRecord, assertContentDecision
});
exports.legacyAcceptance = (state, record) => {
    const legacyAcceptance = legacyReview.inspect(state, record);
    return legacyAcceptance ? { legacyAcceptance } : {};
};
` + admission)
  const content = '(0, work_gates_js_1.assertWorkContentAdmission)(state, current, input.status === "done" ? "done" : "start");'
  patch(content, `if (finalizing && typeof input.summary === 'string' && input.summary.startsWith('legacy-acceptance '))
            legacyReview.admit(state, current, input);
        else
            ` + content)
  const show = 'contentImpact: (0, work_requirements_js_1.readWorkContentImpact)(record),\n            workContent: projectContexts.workContent,'
  patch(show, show + '\n            ...workspace_js_1.legacyAcceptance(state, record),')
  return source
}
