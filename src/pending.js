/**
 * 会话待确认事项（提问 / 审批）的进程内暂存。
 *
 * 宿主只观察事件：在 user-questions/request 与 approval/request 的 waterfall 中
 * 记录正在等待用户确认的事项，事件结束后立刻移除；不认领请求、不改变原流程。
 * 客户端轮询 /tasklist/api/pending，把事项转成任务清单里的待办。
 */

const pendingBySession = new Map()
/** 已转成任务的来源，避免重复点击「加入任务清单」时重复创建。 */
const addedSources = new Map()
let seq = 0
const diagnostics = {
  listenersRegistered: false,
  recorded: 0,
  skippedNoSession: 0,
  lastTitle: '',
  lastSessionId: '',
  lastAt: 0,
  lastPendingStartedAt: 0,
  lastPendingEndedAt: 0,
  lastPendingDurationMs: 0,
  pollRequests: 0,
  pollNonEmpty: 0,
  lastPollAt: 0,
  lastPollHadItems: false,
}

/** 统计客户端对 /pending 的轮询（排查提示条是否及时看到待确认事项）。 */
export function markPendingPoll(sessionId, itemCount) {
  diagnostics.pollRequests += 1
  diagnostics.lastPollAt = Date.now()
  diagnostics.lastPollHadItems = itemCount > 0
  if (itemCount > 0) diagnostics.pollNonEmpty += 1
}

/** 记录宿主是否成功挂上事件监听（用于排查事件没被捕获的问题）。 */
export function markPendingListeners(registered) {
  diagnostics.listenersRegistered = registered === true
}

/** 读取待确认事项捕获的诊断信息。 */
export function pendingDebug() {
  return { ...diagnostics }
}

function sourceKey(sessionId, entryType, entryId) {
  return `${sessionId}:${entryType}:${entryId}`
}

/** 生成一个进程内唯一的待确认条目标识。 */
export function nextPendingId(prefix) {
  seq += 1
  return `${prefix}-${seq}`
}

/**
 * 记录一条待确认事项。
 * @returns 可用于 dropPending 的引用；sessionId 为空时返回 null。
 */
export function recordPending(sessionId, { entryType, entryId, title, description }) {
  diagnostics.lastTitle = String(title ?? '')
  diagnostics.lastAt = Date.now()
  diagnostics.lastSessionId = typeof sessionId === 'string' ? sessionId : ''
  if (typeof sessionId !== 'string' || sessionId === '') {
    diagnostics.skippedNoSession += 1
    return null
  }
  diagnostics.recorded += 1
  diagnostics.lastPendingStartedAt = Date.now()
  diagnostics.lastPendingEndedAt = 0
  const bucket = pendingBySession.get(sessionId) ?? new Map()
  const key = `${entryType}:${entryId}`
  bucket.set(key, {
    entryId,
    entryType,
    title,
    description,
    createdAt: Date.now(),
  })
  pendingBySession.set(sessionId, bucket)
  return { sessionId, key }
}

/** 事件结束后移除待确认事项。 */
export function dropPending(reference) {
  if (reference === null || reference === undefined) return
  const bucket = pendingBySession.get(reference.sessionId)
  if (bucket === undefined) return
  bucket.delete(reference.key)
  if (bucket.size === 0) pendingBySession.delete(reference.sessionId)
  const now = Date.now()
  diagnostics.lastPendingEndedAt = now
  diagnostics.lastPendingDurationMs = diagnostics.lastPendingStartedAt > 0
    ? now - diagnostics.lastPendingStartedAt
    : 0
}

/** 列出某会话当前仍待确认的事项。 */
export function listPending(sessionId) {
  const bucket = pendingBySession.get(sessionId)
  return bucket === undefined ? [] : [...bucket.values()]
}

/** 查询一条待确认事项，不移除。 */
export function getPending(sessionId, entryType, entryId) {
  const bucket = pendingBySession.get(sessionId)
  if (bucket === undefined) return null
  return bucket.get(`${entryType}:${entryId}`) ?? null
}

/** 移除一条待确认事项。 */
export function removePending(sessionId, entryType, entryId) {
  const bucket = pendingBySession.get(sessionId)
  if (bucket === undefined) return
  bucket.delete(`${entryType}:${entryId}`)
  if (bucket.size === 0) pendingBySession.delete(sessionId)
  const now = Date.now()
  diagnostics.lastPendingEndedAt = now
  diagnostics.lastPendingDurationMs = diagnostics.lastPendingStartedAt > 0
    ? now - diagnostics.lastPendingStartedAt
    : 0
}

/** 取出并移除一条待确认事项。 */
export function consumePending(sessionId, entryType, entryId) {
  const item = getPending(sessionId, entryType, entryId)
  if (item === null) return null
  removePending(sessionId, entryType, entryId)
  return item
}

/** 查询某个来源是否已转成任务，用于幂等。 */
export function getAddedSource(sessionId, entryType, entryId) {
  return addedSources.get(sourceKey(sessionId, entryType, entryId)) ?? null
}

/** 记住某个来源已转成的任务编号。 */
export function rememberAddedSource(sessionId, entryType, entryId, value) {
  addedSources.set(sourceKey(sessionId, entryType, entryId), value)
}
