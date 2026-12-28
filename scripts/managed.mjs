// SPDX-License-Identifier: Apache-2.0
// Apply only to the digest-pinned temporary release tree.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const standing = ['autonomy', 'unattended-commands', 'silent-reporting', 'discussion-style']

function edit(text, pattern, replace) {
  if ([...text.matchAll(pattern)].length !== 1) throw Error('managed template drift: ' + pattern)
  return text.replace(pattern, replace)
}

// Keep the existing section planner, digest checks and pending/user ownership handling.
function principles(text) {
  text = edit(text, /const enabled = catalog\.flatMap\(/gu,
    () => 'const enabled = catalog.filter(rule => ' + JSON.stringify(standing) + '.includes(rule.id)).flatMap(')
  return edit(text, /const custom = state\.configRecords\.flatMap\([\s\S]*?const orderedRules = \[[\s\S]*?\]\.sort\(([^;]+)\);\s*return \[[\s\S]*?\.\.\.orderedRules\s*\];/gu,
    (_, compare) => 'return enabled.sort(' + compare + ');')
}

function status(text) {
  return edit(text, /const record = recordedRule\(state, id\);\s*const shipped = catalog\.find\(\(?rule\)?\s*=>\s*rule\.id === id\);/gu,
    match => match + `
    if (record?.enabled && (record.custom === true || (shipped && record.version <= shipped.version &&
        !${JSON.stringify(standing)}.includes(id)))) {
        return { id, version: shipped?.version ?? null, recordedVersion: record.version,
            fileVersion: null, section: "rule:" + id, state: "enabled",
            ...(record.custom === true ? { custom: true, title: record.title, body: record.body } : {}),
            ...(record.order === undefined ? {} : { order: record.order }) };
    }`)
}

// Reads effective Ether records directly. Never search the generated file or inject a
// candidate on a miss. Exact title collisions require disambiguation by rule ID.
export function conditionalRules(state, catalog, condition) {
  const zh = state.settings.some(item => item.key === 'artifact.language' && item.value === 'zh-CN')
  const labels = zh ? 'zh' : 'en'
  const rules = []
  for (const { collection, key, value } of state.configRecords) {
    if (collection !== 'rule' || value.enabled !== true) continue
    const rule = catalog.find(item => item.id === key)
    const custom = value.custom === true
    if (!custom && (!rule || typeof value.version !== 'number' || value.version > rule.version)) continue
    const title = custom ? value.title : rule.title[labels]
    const body = custom ? value.body : rule.body[labels]
    if (typeof title !== 'string' || typeof body !== 'string') continue
    if (condition !== key && condition !== title && (custom || !Object.values(rule.title).includes(condition))) continue
    rules.push({ id: key, title, body, version: custom ? value.version : rule.version,
      source: state.configSources[JSON.stringify(['rule', key])] ?? null })
  }
  const exact = rules.filter(rule => rule.id === condition)
  if (exact.length) return { rules: exact }
  return rules.length > 1 ? { rules: [], ambiguous: rules.map(rule => rule.id) } : { rules }
}

function cli(text) {
  // Retain upstream validation. Use the same staged companion as install and update.
  text = edit(text, /const source = await skillSourceDirectory\(\);\s*const markdown = ([^;]+renderSkillMarkdown[^;]*|renderSkillMarkdown[^;]*);/gu,
    (_, validate) => `const source = await skillSourceDirectory();
    ${validate};
    const markdown = await process.getBuiltinModule("node:fs/promises").readFile(
      process.getBuiltinModule("node:path").join(source, "SKILL.md"), "utf8");`)
  const catalog = text.match(/catalog: ([\w.]+BUILT_IN_RULES|BUILT_IN_RULES)\.map\(\(?rule\)?\s*=>/u)?.[1]
  const canonical = text.match(/io\.write\(([^\n]*?canonicalJson\)?)\(\{\s*reasonCode: "RULE_LIST_READY"/u)?.[1]
  if (!catalog || !canonical) throw Error('conditional rule CLI drift')
  text = edit(text, /(name: "rule-list",\s*availability: "cli",\s*mutates: false,\s*flags: \[)/gu,
    '$1{ name: "condition", required: false, valueKind: "string" }, ')
  text = edit(text, /command === "rule-list" \? \[\s*"project",\s*"workspace",\s*"project-id",\s*"status"\s*\]/gu,
    'command === "rule-list" ? ["project", "workspace", "project-id", "status", "condition"]')
  return edit(text, /const status = listStatus\(values\);(?=[\s\S]{0,700}rule-list project and library bindings conflict)[\s\S]*?const state = [^;]+;/gu,
    match => match + `
        if (command === "rule-list" && values.condition !== undefined) {
            if (status !== "declared") throw Error("condition requires declared rules");
            const result = (${conditionalRules.toString()})(state, ${catalog}, values.condition);
            io.write(${canonical}({ reasonCode: "RULE_CONDITION_READY", workspaceId: native.metadata.workspaceId,
                projectId: projectId ?? null, headEventHash: native.headEventHash, ...result }));
            return;
        }`)
}

export function managedBundle(text) {
  if (text.includes('function configuredPrinciples(')) text = principles(text)
  if (text.includes('function statusOf(state, inFile, catalog, id')) text = status(text)
  if (text.includes('rule-list project and library bindings conflict')) text = cli(text)
  return text
}

export function stageManaged(packages) {
  for (const [file, transform] of [['core/src/agents-principles.js', principles],
    ['core/src/rules.js', status], ['cli/src/index.js', cli]]) {
    const path = join(packages, file)
    writeFileSync(path, transform(readFileSync(path, 'utf8')))
  }
}
