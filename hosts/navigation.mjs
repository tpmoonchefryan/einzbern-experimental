// SPDX-License-Identifier: Apache-2.0
// Applied only to the digest-pinned distribution. Keep all command vocabulary
// and ownership templates so upgrades and removal recognize prior installs.
export const navigationLine = 'See the Mana Orchestrate skill for Einzbern memory and project guidance.'

function once(text, before, after) {
  if (text.split(before).length !== 2) throw Error('navigation baseline drift: ' + before)
  return text.replace(before, () => after)
}

export function patchNavigation(name, source) {
  if (name === 'einzbern') {
    let text = once(source, 'groups: Object.freeze(groups)',
      'groups: Object.freeze(host === "devin" || !install ? groups : { UserPromptSubmit: groups.UserPromptSubmit })')
    text = once(text, 'const wanted = wantedKiroHooks(request);',
      'const wanted = wantedKiroHooks(request).filter(entry => entry.trigger === "UserPromptSubmit");')
    text = once(text, 'const wanted = wantedAntigravityGroup(request);',
      'const legacy = wantedAntigravityGroup(request);\n    const wanted = legacy && { PreInvocation: legacy.PreInvocation };')
    text = once(text, '!("PreInvocation" in value) || !("PreToolUse" in value)',
      '!("PreInvocation" in value) || (keys.length > 1 && !("PreToolUse" in value))')
    return once(text, 'ownedEvents: wanted === null ? [] : [\n            "SessionStart",\n            "PreInvocation",\n            "PreToolUse"\n        ]',
      'ownedEvents: wanted === null ? [] : ["PreInvocation"]')
  }
  if (name !== 'einzbern-hook') return source
  // After userDisabled and native event normalization, before peer recovery,
  // prompt recall, delivery receipts or reminders. A stale registration cannot
  // turn a tool call into a second prompt.
  const anchor = 'if (event === "subagent-stop")'
  return once(source, anchor, `if (["codex", "claude-code", "kiro", "antigravity"].includes(host)) {
        const empty = host === "antigravity" ? "{}\\n" : null;
        if (name !== "UserPromptSubmit" || typeof libraryPath !== "string") return empty;
        if (host === "antigravity" && body.invocationNum !== undefined && body.invocationNum !== 0) return empty;
        const input = host === "kiro" ? process.env.USER_PROMPT ?? body.prompt
            : host === "antigravity" ? body.lastUserInput ?? body.prompt : body.prompt;
        if (typeof input !== "string" || !input.trim()) return empty;
        return hookProtocolOutput(host, name, [${JSON.stringify(navigationLine)}]) + "\\n";
    }
    ` + anchor)
}
