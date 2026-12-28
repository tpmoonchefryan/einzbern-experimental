// SPDX-License-Identifier: Apache-2.0
// Applied only to the pinned CLI after package.mjs has verified its digest.
// Keep the upstream argument parser, lease checks, admission, locks, gate
// processes, proof verification and final write path in control.
export function gatePipeline(source) {
  const patch = (anchor, replacement) => {
    if (source.split(anchor).length !== 2) throw Error('unexpected gate pipeline baseline: ' + anchor.slice(0, 70))
    source = source.replace(anchor, () => replacement)
  }
  const append = (anchor, more) => patch(anchor, anchor + more)
  const before = (anchor, more) => patch(anchor, more + anchor)

  // This is after --checks-from, before both the involved and workless paths.
  const configured = 'state.configRecords.some(row => row.collection === "variable" && (row.key === "gate.scopes" || row.key.startsWith("gate.profile.")))'
  before('const targets = await withLocalGateExecution(values, (executeRun) => workGateTargets(native, values, execute, executeRun));', `
    if (${configured.replace('state.', 'native.')}) {
        const { scopedGates } = await import('../emx/engine/gate-pipeline.mjs')
        const result = await withLocalGateExecution(values, executeRun => scopedGates(native, {
            workIds: values["work-id"] === undefined ? [] : listValue(values["work-id"]),
            projectId: values["project-id"], project: values.project, release: (0, cli_args_js_1.booleanValue)(values.release, "release"),
            base: values.base, baseByRoot: values["base-by-root"] === undefined ? undefined : argumentJsonValue(values["base-by-root"], "base-by-root"),
            at: values.at, execute, executeRun, gatesProjectRoot, verificationPlanFields
        }))
        if (result !== null) return { targets: result }
    }
    `)

  // Both context APIs must include the scoped declaration status before
  // taking the admission digest or rendering a handoff. The native project
  // reader continues to resolve registrations and all other settings.
  before('async function workProjectContexts(state, workId, home, executionRequest) {', `
async function gateProjectTarget(state, workId, reference, home, execution) {
    const context = await resolveProjectTargetFromSnapshot(reference, home, new Set(), execution);
    if (!state.configRecords.some(row => row.collection === 'variable' && row.key.startsWith('gate.profile.'))) return context;
    const { profileTarget } = await import('../emx/engine/gate-profile.mjs');
    return profileTarget(state, workId, context);
}
`)
  patch('return await resolveProjectTargetFromSnapshot(reference, snapshot.home, new Set(), execution);',
    'return await gateProjectTarget(state, workId, reference, snapshot.home, execution);')
  patch('involvedProjects.targets.map((reference) => resolveProjectTargetFromSnapshot(reference, home, new Set(), execution))',
    'involvedProjects.targets.map((reference) => gateProjectTarget(state, workId, reference, home, execution))')

  // Single and batch validation must report an illegal transition before
  // attempting to resolve a possibly absent repository. Preview the same
  // deltas, in order, in memory. Never append events in this branch.
  const transition = 'const verdict = before === null ? null : await doneGates(before, ['
  before(transition, `
            if (before !== null) {
                const current = before.work.find(row => !row.tombstone && row.id === values.id)
                if (current) {
                    if (values["expected-revision"] !== undefined &&
                        (0, cli_args_js_1.integerValue)(values, "expected-revision") !== current.revision)
                        throw new index_js_1.WorkspaceError("WORKSPACE_INPUT_INVALID", "work revision changed; reload before saving")
                    const next = work_validation_js_1.validationTransition(before.work, current, values.status, values.summary)
                    if (next.problem) throw new index_js_1.WorkspaceError("WORKSPACE_INPUT_INVALID", next.problem)
                    if (current.status !== next.status || (current.labels ?? []).find(work_validation_js_1.isValidationLabel) === next.marker)
                        index_js_2.assertWorkTransition(current.status, next.status)
                }
            }
            `)
  patch('async function applyWorkBatch(workspaceRoot, document, options) {',
    'async function applyWorkBatch(workspaceRoot, document, options, preview) {')
  append('const deltas = members.map((member) => (0, work_batch_delta_js_1.createWorkBatchMemberDelta)(member, options));', `
    if (preview) {
        let view = preview
        for (const [index, delta] of deltas.entries()) {
            try {
                const next = delta(view)
                view = { ...view, work: next.work, projects: next.projects }
            } catch (error) {
                throw applyRefusal(members, index, 'delta', error.reasonCode ?? 'WORKSPACE_ERROR', error.message)
            }
        }
        return view.work
    }`)
  const batch = 'const verdict = before === null || doneIds.length === 0 ? null : await doneGates(before, doneIds, batchCreatedKinds(document), values.project, document);'
  patch(batch, `const preview = before && doneIds.length && (${configured.replace('state.', 'before.')} ||
                document.members.some(row => row?.status === "validated"))
                ? await index_js_1.applyWorkBatch(workspace, document, { occurredAt: at, actorId: values.actor }, before) : null
            ` + batch.replace('project, document);', 'project, document, preview);'))
  patch('async function doneGates(state, workIds, created, project, batch) {',
    'async function doneGates(state, workIds, created, project, batch, preview) {')
  before('const targets = [\n        ...new Set(stories.map((record) => record.projectId))', `
    if (${configured}) {
        const { scopedGates } = await import('../emx/engine/gate-pipeline.mjs')
        const result = await scopedGates(state, {
            work, preview, workIds: stories.map(row => row.id), project, gatesProjectRoot,
            assertDoneGates: index_js_1.assertDoneGates
        })
        if (result !== null) return result
    }
    `)

  // The native proof cache used to share a namespace between --checks-from
  // and formal checks. Include the selected obligations and the full candidate
  // in both the proof path and its input digest, even for portable proofs.
  append('directory: gateRunsDirectory(scope.libraryId, scope.deviceHome),', `
        gateScope: plan.evidenceOnly ? 'evidence-only' : plan.gateScope,`)
  append('directory: gateRunsDirectory(run.libraryId, scope.deviceHome),', `
        gateScope: scope.gateScope,`)
  append('rootBindings: (0, gates_plan_js_1.gateRootBindings)(gates)', `,
        gateScope: input.gateScope, env: input.env`)
  const identity = '\n            ...context.gateScope ? { gateScope: context.gateScope } : {},'
  append('schemaVersion: proofSchema,\n            command,', identity)
  append('projectId: projectId ?? null,\n        gate: gate.name,', identity)
  before('const file = (0, node_path_1.join)(context.directory, existing.outputFile);', `
        if (context.gateScope && context.gateScope !== 'evidence-only') {
            const { verifiedOrigin } = await import('../emx/engine/gate-receipt.mjs')
            if (!await verifiedOrigin(context, existing)) return { inputDigest, reason: 'invalid-scope-receipt' }
        }
        `)

  // Digest the actual process stream, including the native direct-to-file
  // path. Reading the log for the first time after the loop would let
  // another gate rewrite it through EINZBERN_GATE_RUN_PRIOR.
  patch('function runGateProcess(command, cwd, timeoutMs, outputBytes, env, outputFd) {',
    'function runGateProcess(command, cwd, timeoutMs, outputBytes, env, outputFd, capture) {')
  before('if (outputFd !== undefined) {\n                (0, node_fs_1.writeFileSync)(outputFd, chunk);',
    'capture?.update(chunk);\n            ')
  const launch = 'const outcome = await runGateProcess(command, cwd, gateTimeoutMs(timeoutMs, gate, gateEnvironment), outputBytes, gateEnvironment, raw?.fd);'
  before('const startedAt = new Date().toISOString();\n            const started = performance.now();',
    'await options.verifyScope?.(gate.root, cwd);\n            ')
  patch(launch, `const capture = context.gateScope && context.gateScope !== 'evidence-only'
                ? (0, node_crypto_1.createHash)('sha256') : undefined;
            ` + launch.replace('raw?.fd);', 'raw?.fd, capture);') + `
            const scopeOutputSha256 = capture?.digest('hex');`)
  append('outputBytes: actualBytes,\n                truncated: outcome.truncated,', `
                ...scopeOutputSha256 ? { scopeOutputSha256 } : {},`)
  before('results.push(result);\n        const sourceRunId = result.outputFile.split("/")[0];', `
        if (plan.gateScope) {
            if (result.verification?.mode === 'reused') result.scopeOutputSha256 = result.verification.outputSha256
            const { checkedOutput } = await import('../emx/engine/gate-receipt.mjs')
            await checkedOutput(await (0, promises_1.realpath)(directory), runId, result)
        }
        `)
  return source
}
