// Compatibility for already enrolled v2 desktop identities only. This checks
// provenance and identity, never the permission needed to start another peer.
// Kept self-contained for the distribution's bundled and modular readers.
export function enrolledDesktopIdentity(main, coordinator, identity) {
  const row = value => !!value && typeof value === 'object' && !Array.isArray(value)
  const fields = (value, names) => row(value) && Object.keys(value).length === names.length &&
    names.every(key => Object.hasOwn(value, key))
  const local = (raw, key, id) => row(raw) && raw.hostId === 'local' && raw[key] === id
  const summary = (raw, id) => local(raw, 'id', id) && raw.kind === 'codex' &&
    typeof raw.cwd === 'string' && Number.isSafeInteger(raw.updatedAt) && raw.updatedAt > 0 &&
    Object.keys(raw).every(name => ['cwd', 'hostId', 'id', 'isUnread', 'kind', 'projectId', 'status',
      'summary', 'summaryOriginalChars', 'summaryTruncated', 'title', 'updatedAt'].includes(name))
  const created = (raw, id) => fields(raw, ['hostId', 'threadId']) && local(raw, 'threadId', id)
  const a = main?.conversationId
  const b = coordinator?.conversationId
  if (!a || !b || a === b || a !== identity?.mainId || b !== identity?.coordinatorId) return false
  const m = main.raw
  const c = coordinator.raw
  const list = 'mcp__codex_app__list_threads'
  const pair = (mp, cp) => main.conversationPointer === mp && coordinator.conversationPointer === cp
  const file = (name, tail) => typeof name === 'string' && (name === tail || name.endsWith('/' + tail))
  const sameList = pattern => typeof coordinator.sourceRef === 'string' && pattern.test(coordinator.sourceRef) &&
    main.sourceRef === coordinator.sourceRef.slice(0, -1) + '1'
  if (pair('/id', '/id')) {
    const source = main.sourceRef === list && coordinator.sourceRef === list ||
      sameList(/(?:^|\/)(?:thread-identities-[\w-]+\.json#\/raw|thread-list-pre-dispatch-[\w-]+\.json#\/rawResponse)\/threads\/0$/u)
    return source && summary(m, a) && summary(c, b)
  }
  if (pair('/thread/id', '/thread/id')) {
    const wrapped = (raw, id) => fields(raw, ['schemaVersion', 'thread']) &&
      raw.schemaVersion === 1 && summary(raw.thread, id)
    return sameList(/(?:^|\/)native-thread-list-parsed-[\w-]+\.json#\/threads\/0$/u) &&
      wrapped(m, a) && wrapped(c, b)
  }
  if (pair('/id', '/threadId')) {
    return file(coordinator.sourceRef, 'coordinator-create-return.json') &&
      file(main.sourceRef, 'main-identity-list-raw.json') &&
      fields(m, ['id', 'hostId']) && local(m, 'id', a) && created(c, b)
  }
  if (!pair('/extracted/id', '/extracted/threadId') ||
      !file(coordinator.sourceRef, 'coordinator-create-response.json#content[0].text') ||
      !/(?:^|\/)main-identity-refresh-\d+\.json#\/extracted\/id$/u.test(main.sourceRef)) return false
  const extracted = (raw, tool) => fields(raw, ['sourceTool', 'rawResponseText', 'extracted']) &&
    typeof raw.rawResponseText === 'string' && raw.sourceTool === tool
  if (!extracted(c, 'mcp__codex_app__create_thread') || !extracted(m, list) ||
      !created(c.extracted, b) || !summary(m.extracted, a)) return false
  try {
    const threads = JSON.parse(m.rawResponseText).threads
    return created(JSON.parse(c.rawResponseText), b) && Array.isArray(threads) &&
      threads.filter(item => summary(item, a)).length === 1
  } catch {
    return false
  }
}
