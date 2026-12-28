// SPDX-License-Identifier: Apache-2.0
// Build-time overlay on the pinned, already authenticated CLI bundle only.
// Share a validated generation on the resident path. Keep the entire native
// workspace reader and every body filter for the fallback path.
function replace(source, anchor, change) {
  const start = source.indexOf(anchor)
  if (start < 0 || start !== source.lastIndexOf(anchor)) throw Error('reference reader shape changed')
  return source.slice(0, start) + change + source.slice(start + anchor.length)
}

export function entityReferences(text) {
  const work = '    if (!user && recordId.startsWith("work:") && decision === undefined)'
  return replace(text, work, '    if (!user && decision === undefined && /^(project|tool):/u.test(recordId))\n' +
    '        return { ref, id, kind: recordId.split(":")[0], user };\n' + work)
}

export function referenceReader(source) {
  const ids = new Set([...source.matchAll(/const recall_authority_js_1 = __einzbernBundleRequire\((\d+)\);/gu)]
    .map(match => match[1]))
  if (ids.size !== 1) throw Error('ambiguous recall authority')
  // This path must always use the same validateWorkspace as recall-read,
  // including on Linux with a materialized checkpoint available.
  const authority = 'async function readRecallAuthority(root, validate = false) {\n' +
    '    const boundRoot = await (0, promises_1.realpath)(root);\n    let state = null;\n' +
    '    if (process.platform === "linux" &&'
  let text = replace(source, authority, authority
    .replace('validate = false)', 'validate = false, fullValidation = false)')
    .replace('if (process.platform', 'if (!fullValidation && process.platform'))

  text = entityReferences(text)
  const body = 'async function readKnowledgeBodies(workspaceRoot, ids, options) {'
  text = replace(text, body, body.replace('options)', 'options, authority)'))
  const reader = '        return results;\n    });\n}\n' +
    'async function withKnowledgeBodyReader(workspaceRoot, options, operation) {'
  text = replace(text, reader, reader.replace('});', '}, authority);')
    .replace('operation)', 'operation, authority)'))
  const scan = '    const scan = await scanKnowledgeStore(workspaceRoot, options, false, "metadata-only");\n' +
    '    const backend = storeBackendFor(scan.storeRoot, options);\n    const disclosure = trailingDisclosure(scan);\n' +
    '    return operation((id) => crestBodyAnswer(scan, id, options, backend, scan.workspace, disclosure));'
  text = replace(text, scan, scan.replace('await scanKnowledgeStore(', 'authority === undefined ? await scanKnowledgeStore(')
    .replace('"metadata-only");', '"metadata-only") :\n' +
      '        await scanKnowledgeStoreAt(await knowledgeStorePlace(workspaceRoot, authority), options, false, "metadata-only", false, false);'))

  const start = 'async function readRecallReferences(workspace, at, references, full) {\n' +
    '    const state = await (0, index_js_1.validateWorkspace)(workspace);'
  text = replace(text, start, start.replace('const state = await', `const confirm = references.some(ref => ref.kind === "card" && !ref.user)
        ? await import('../emx/engine/reference-scope.mjs').then(m => m.referenceScope(workspace)) : undefined;
    const view = confirm ? await __einzbernBundleRequire(` + [...ids][0] + `).readRecallAuthority(workspace, true, true) : undefined;
    const state = view ? view.state : await`))
  const options = '                ...user ? {\n                    scope: "user"\n                } : {}\n' +
    '            });\n            for (const item of results) {'
  text = replace(text, options, options.replace('});', '}, user ? undefined : view?.authority);'))
  const finish = '    return {\n        schemaVersion: "tcrn.recall-read.v1",'
  text = replace(text, finish, '    if (references.some(ref => ref.kind === "project" || ref.kind === "tool")) {\n' +
    "        const { readEntities } = await import('../emx/hosts/reference.mjs');\n" +
    '        await readEntities(state, at, references, records);\n' +
    '    }\n    if (confirm) await confirm(state);\n' + finish)

  // Scope-specific governance reads exit before this point. Preserve the
  // original serialization and call the observer only after io.write returns.
  const read = '        const result = await readRecallReferences(values.workspace, at, references, ' +
    '(0, cli_args_js_1.booleanValue)(values.full, "full"));\n'
  return replace(text, read + '        io.write((0, index_js_2.canonicalJson)(result));',
    "        const observe = await import('../emx/traces/reference.mjs').then(m => m.beginReference()).catch(() => undefined);\n" +
    "        const { readFromBundle } = await import('../emx/hosts/reference-entry.mjs');\n" +
    '        const full = (0, cli_args_js_1.booleanValue)(values.full, "full");\n' +
    '        const result = await readFromBundle({ workspace:values.workspace, at, full, refs:references.map(r => r.ref) })\n' +
    '            ?? await readRecallReferences(values.workspace, at, references, full);\n' +
    '        const payload = (0, index_js_2.canonicalJson)(result);\n' +
    '        io.write(payload);\n        await observe?.(references, result, payload);')
}
