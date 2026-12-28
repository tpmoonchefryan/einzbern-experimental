// SPDX-License-Identifier: Apache-2.0
// Adapt the digest-checked distribution. The device launcher can outlive its
// engine, so a rollback must restore the older engine's exact matching rules.
export function recallLauncher(source, replace) {
  const match = 'const entry = matchRegistry(entries, directory);'
  return replace(source, match, `const prompt = ["user-prompt-submit", "UserPromptSubmit", "PreInvocation", "PromptSubmit"].includes(event);
  const reader = prompt ? await import(hookEntryUrl(join(device, ENGINE_DIRECTORY), currentVersion(join(device, ENGINE_DIRECTORY)))) : null;
  const entry = reader?.matchRecallEntry
    ? await reader.matchRecallEntry(entries, directory)
    : matchRegistry(entries, directory);`)
}

function recallInputs(source, replace) {
  // Keep the existing role guard, including archived bindings held in the
  // bundled module's WeakMap. Project cards use the full library.
  const modules = new Set([...source.matchAll(/const knowledge_scope_js_1 = __einzbernBundleRequire\((\d+)\);/gu)]
    .map(match => match[1]))
  if (modules.size !== 1) throw Error('ambiguous knowledge scope')
  const records = 'const records = answer["records"] ?? [];\n            const cards = records.map'
  source = replace(source, records, `const records = answer["records"] ?? [];
            const selected = options.roleProjectId === undefined ? records : records.filter(record =>
                record.scope !== "role" || __einzbernBundleRequire(${[...modules][0]}).intrinsicScopeMatchesProject(record, options.roleProjectId));
            const cards = selected.map`)
  // Preserve the user store prefix in the full-text formatter, not just the
  // compact candidates view. The original formatter still measures each line.
  const user = '${flat(hit.title)} · ${hit.id}${hint}'
  return replace(source, user, user.replace('hit.id', 'recallCandidateRef(hit)'))
}

const binding = "await import('../emx/engine/recall-binding.mjs').then(m => m.recallBinding(process.cwd()))"

export function recallCli(source, replace) {
  let text = recallInputs(source, replace)
  const resolve = 'await (0, registry_js_1.resolveLibrary)(process.cwd(), undefined, {\n            workspaceFlag: true\n        })'
  text = replace(text, resolve, binding)
  const inferred = 'resolved.entry.projectId !== undefined && values["project-id"] === undefined'
  text = replace(text, inferred, inferred.replace('!== undefined', '!= null'))
  const general = 'await (0, index_js_1.resolveLibrary)(process.cwd(), undefined, {\n        workspaceFlag: true\n    })'
  text = replace(text, general, 'command === "recall-read" ? ' + binding + ' : ' + general)

  // readRecallQuery is shared by project-scoped management commands. Only
  // recall receives the whole library, while settings stay target-specific.
  const cards = 'readRecallCards)(workspace, {\n        ...projectId === undefined'
  text = replace(text, cards, cards.replace('...projectId', '...options.globalRecall ? { roleProjectId: projectId ?? null } : projectId'))
  const docs = 'recallInputsFromState)(state, cards.cards, {\n                scopeExcerptBytes,\n                metadataOnly,\n                ...projectId === undefined'
  text = replace(text, docs, docs.replace('...projectId', '...options.globalRecall || projectId'))
  const key = 'checkpoint: `${state.headEventHash}:${cards.digest}:scope-bytes='
  text = replace(text, key, key.replace('${state.headEventHash}', '${options.globalRecall ? "library:" : ""}${state.headEventHash}'))
  const review = '} : {} : (0, recall_inputs_js_1.governanceCandidates)(authorityState, governance,'
  text = replace(text, review, review.replace(' : {} : ', ` : decisions === "valid" ? {
                governanceReview: { targetProjectId: null, reasonCode: "NO_TARGETED_DECISIONS", references: [] }
            } : {} : `))
  const view = 'explain: values.view === "preview",'
  return replace(text, view, 'globalRecall: true,\n        ' + view)
}

export function recallHook(source, replace) {
  let text = recallInputs(source, replace)
  const confirm = 'const resolved = await (0, registry_js_1.resolveLibrary)(cwd);'
  text = replace(text, confirm, 'const resolved = ' + binding.replace('process.cwd()', 'cwd') + ';')
  // Rounding the host timestamp down to seconds makes a card created
  // earlier in the same second appear to have been written in the future.
  text = replace(text, 'const at = request.at ?? currentInstant();', 'const at = request.at ?? new Date().toISOString();')
  const target = 'const projectId = library.entry.projectId;'
  text = replace(text, target, 'const projectId = library.entry.projectId ?? undefined;')
  const settings = 'effectiveProjectState)(rawState, library.entry.projectId)'
  text = replace(text, settings, 'effectiveProjectState)(rawState, projectId)')
  const cards = 'status: "valid",\n        ...projectId === undefined ? {} : {\n            projectId\n        }\n    }, authorityPromise'
  text = replace(text, cards, 'status: "valid", roleProjectId: projectId ?? null\n    }, authorityPromise')
  const docs = 'metadataOnly,\n                ...projectId === undefined ? {} : {\n                    projectId\n                }\n            }))'
  text = replace(text, docs, 'metadataOnly\n            }))')
  // A project-only index from an older version may have an identical card
  // digest yet omit other projects' work and minutes.
  const checkpoint = 'checkpoint: `${state.headEventHash}:${digest}${metadataOnly'
  text = replace(text, checkpoint, 'checkpoint: `library:${state.headEventHash}:${digest}:scope-bytes=${scopeExcerptBytes}${metadataOnly')
  return text + `
export async function matchRecallEntry(entries, directory) {
    const { selectRecallEntry } = await import('../emx/engine/recall-binding.mjs')
    return selectRecallEntry(entries, directory)
}
`
}
