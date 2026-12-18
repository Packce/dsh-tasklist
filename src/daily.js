/**
 * dsh-tasklist —— 每日提醒与拖延记录。
 *
 * - 提醒：到点后通过应用机器人往群里发一条消息
 * - 打卡：把「今日未完成」的原因与处理方式写入「00-拖延记录」多维表格
 * - 顺延：只把今日未完成的排到明天空闲时段，或按清单整体延后一天（含今天）
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TZ_OFFSET_MINUTES = Number(process.env.FEISHU_TZ_OFFSET_MINUTES ?? 480)
const DAY_MS = 86_400_000

/** 当前本地日期 YYYY-MM-DD。 */
export function localYMD(date = new Date()) {
  const d = new Date(date.getTime() + TZ_OFFSET_MINUTES * 60_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 当前本地时刻 HH:MM。 */
export function localHHMM(date = new Date()) {
  const d = new Date(date.getTime() + TZ_OFFSET_MINUTES * 60_000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/** YYYY-MM-DD 加天数。 */
export function addDays(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS)
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

/** 把机器毫秒时间戳变成 YYYY-MM-DD（按本地时区）。 */
export function msToYMD(ms) {
  return localYMD(new Date(Number(ms)))
}

const LOCAL_OFFSET_MS = TZ_OFFSET_MINUTES * 60_000

/** 某个本地日期的 00:00 对应的绝对毫秒。 */
function localDayStartMs(ymd) {
  const [y, m, d] = ymd.split('-').map(Number)
  return Date.UTC(y, m - 1, d) - LOCAL_OFFSET_MS
}

/** 解析 HH:MM 为当天分钟数；允许用 24:00 表示当天结束。 */
function parseMinuteOfDay(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (minute > 59) return null
  if (hour === 24 && minute === 0) return 1440
  if (hour > 23) return null
  return hour * 60 + minute
}

/** 合并重叠或相邻的时间段。 */
function mergeIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [start, end] of sorted) {
    if (end <= start) continue
    const last = merged[merged.length - 1]
    if (last === undefined || start > last[1]) merged.push([start, end])
    else last[1] = Math.max(last[1], end)
  }
  return merged
}

/** 从 available 中扣掉 occupied，返回真正空闲的连续时间段。 */
function subtractIntervals(available, occupied) {
  const output = []
  const holes = mergeIntervals(occupied)
  for (const [start, end] of mergeIntervals(available)) {
    let cursor = start
    for (const [holeStart, holeEnd] of holes) {
      if (holeEnd <= cursor) continue
      if (holeStart >= end) break
      if (holeStart > cursor) output.push([cursor, Math.min(holeStart, end)])
      cursor = Math.max(cursor, holeEnd)
      if (cursor >= end) break
    }
    if (cursor < end) output.push([cursor, end])
  }
  return output.filter(([start, end]) => end > start)
}

/** 明天已有任务占用的时间段（裁剪到明天 00:00–24:00）。 */
function occupiedIntervalsOnDay(tasks, ymd, excludeIds) {
  const dayStart = localDayStartMs(ymd)
  const dayEnd = dayStart + DAY_MS
  const intervals = []
  for (const task of tasks) {
    if (excludeIds.has(task.recordId)) continue
    if (typeof task.startAt !== 'number' || typeof task.endAt !== 'number') continue
    const start = Math.max(task.startAt, dayStart)
    const end = Math.min(task.endAt, dayEnd)
    if (end > start) intervals.push([start, end])
  }
  return intervals
}

/**
 * 把今天未完成的任务塞进明天的空闲时段。
 * 只使用用户填写的时段，并自动避开明天已有的任务。
 */
function allocateNextdayMoves({ tasks, moveTasks, slots, ymd }) {
  if (!Array.isArray(slots) || slots.length === 0) {
    throw new Error(`请填写明天（${ymd}）的空闲时间，例如 09:00-12:00, 14:00-18:00。`)
  }
  const dayStart = localDayStartMs(ymd)
  const requested = []
  for (const slot of slots) {
    const startMin = parseMinuteOfDay(slot?.start)
    const endMin = parseMinuteOfDay(slot?.end)
    if (startMin === null || endMin === null || endMin <= startMin) {
      throw new Error('明天空闲时间格式不正确，请用 HH:MM-HH:MM，例如 09:00-12:00。')
    }
    requested.push([dayStart + startMin * 60_000, dayStart + endMin * 60_000])
  }
  const excludeIds = new Set(moveTasks.map(task => task.recordId))
  const occupied = occupiedIntervalsOnDay(tasks, ymd, excludeIds)
  const free = subtractIntervals(requested, occupied)
  const availableMinutes = Math.floor(free.reduce((sum, [start, end]) => sum + (end - start), 0) / 60_000)
  const neededMinutes = moveTasks.reduce((sum, task) => sum + Math.max(1, Number(task.minutes) || 0), 0)
  if (availableMinutes < neededMinutes) {
    throw new Error(`明天（${ymd}）空闲时间不够：今天未完成的任务需要 ${neededMinutes} 分钟，扣除明天已有任务后可用 ${availableMinutes} 分钟。请补充空闲时间后再提交。`)
  }

  const ordered = [...moveTasks].sort((a, b) => {
    const aStart = typeof a.startAt === 'number' ? a.startAt : Number.MAX_SAFE_INTEGER
    const bStart = typeof b.startAt === 'number' ? b.startAt : Number.MAX_SAFE_INTEGER
    if (aStart !== bStart) return aStart - bStart
    return String(a.code).localeCompare(String(b.code), 'zh-Hans-CN', { numeric: true })
      || String(a.recordId).localeCompare(String(b.recordId))
  })

  const moves = []
  let segmentIndex = 0
  let cursor = free[0][0]
  for (const task of ordered) {
    const need = Math.max(1, Number(task.minutes) || 0) * 60_000
    let placed = false
    while (segmentIndex < free.length) {
      const [segmentStart, segmentEnd] = free[segmentIndex]
      if (cursor < segmentStart) cursor = segmentStart
      if (cursor + need <= segmentEnd) {
        moves.push({
          task,
          date: dayStart,
          startAt: cursor,
          endAt: cursor + need,
        })
        cursor += need
        placed = true
        break
      }
      segmentIndex += 1
      if (segmentIndex < free.length) cursor = free[segmentIndex][0]
    }
    if (!placed) {
      throw new Error(`明天（${ymd}）的空闲时间放不下这些任务，请补充更长的连续空闲时间。`)
    }
  }
  return moves
}

/**
 * 默认接收提醒的群聊。
 * 留空表示未配置：提醒与打卡功能只有在用户自行填入群 Chat ID 后才可用。
 * 不要在这里写入任何真实群 ID。
 */
export const DEFAULT_CHAT_ID = ''

function tasklistDir() {
  const override = (process.env.FEISHU_TASKLIST_STATE_DIR ?? '').trim()
  if (override !== '') return override
  const home = (process.env.DSH_HOME ?? '').trim()
  return home !== '' ? join(home, 'tasklist') : join(homedir(), '.dsh', 'tasklist')
}

/** 读取提醒配置 { time, chatId }。 */
export async function loadNotifyConfig() {
  try {
    const parsed = JSON.parse(await readFile(join(tasklistDir(), 'review-settings.json'), 'utf8'))
    return {
      time: typeof parsed?.notifyTime === 'string' && /^\d{2}:\d{2}$/u.test(parsed.notifyTime) ? parsed.notifyTime : '22:00',
      chatId: typeof parsed?.chatId === 'string' ? parsed.chatId : DEFAULT_CHAT_ID,
    }
  } catch {
    return { time: '22:00', chatId: DEFAULT_CHAT_ID }
  }
}

function statePath() {
  return join(tasklistDir(), 'procrastination.json')
}

/** 每日打卡状态文件路径：记录今天是否已经提交过打卡，防止重复顺延。 */
function checkinStatePath() {
  return join(tasklistDir(), 'checkin-state.json')
}

/** 读取最近一次打卡状态；没有或损坏返回 null。 */
export async function loadCheckinState() {
  try {
    const parsed = JSON.parse(await readFile(checkinStatePath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && typeof parsed.date === 'string'
      ? parsed
      : null
  } catch {
    return null
  }
}

/** 保存打卡状态，供后续拦截同一天的重复提交。 */
export async function saveCheckinState(state) {
  const path = checkinStatePath()
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return path
}

async function loadState() {
  try {
    const parsed = JSON.parse(await readFile(statePath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function saveState(state) {
  const path = statePath()
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

const PROC_FIELDS = [
  { name: '任务', type: 1 },
  { name: '任务编号', type: 1 },
  { name: '所属清单', type: 1 },
  { name: '计划日期', type: 1 },
  { name: '原因', type: 1 },
  { name: '处理方式', type: 1 },
  { name: '记录时间', type: 1 },
]

/** 确保「00-拖延记录」表存在。 */
export async function ensureProcTable(client, folderToken) {
  const saved = await loadState()
  if (saved !== null && typeof saved.appToken === 'string' && saved.appToken !== '') {
    try {
      await client.listTables(saved.appToken)
      return saved
    } catch { /* 表格被删除，重建 */ }
  }
  // 先在目标文件夹里找已存在的「00-拖延记录」，避免失败时反复新建
  let target = null
  if (typeof folderToken === 'string' && folderToken !== '') {
    try {
      const files = await client.listFolderFiles(folderToken)
      const hit = files.find(f => f.type === 'bitable' && f.name === '00-拖延记录')
      if (hit !== undefined) {
        const tables = await client.listTables(hit.token)
        const table = tables[0]
        if (table !== undefined) {
          target = { appToken: hit.token, tableId: table.table_id, url: '' }
        }
      }
    } catch { /* 找不到就新建 */ }
  }
  if (target === null) {
    const created = await client.createBitable({ name: '00-拖延记录', folderToken })
    target = { appToken: created.appToken, tableId: created.tableId, url: created.url }
  }
  const existing = await client.listFields(target.appToken, target.tableId)
  const primary = existing.find(f => f.is_primary === true) ?? existing[0]
  const names = new Set(existing.map(f => f.field_name))
  if (primary !== undefined && primary.field_name !== '任务') {
    await client.updateField(target.appToken, target.tableId, primary.field_id, { name: '任务', type: 1 })
    names.delete(primary.field_name)
    names.add('任务')
  }
  for (const field of PROC_FIELDS) {
    if (names.has(field.name)) continue
    await client.createField(target.appToken, target.tableId, field)
    names.add(field.name)
  }
  await saveState(target)
  return target
}

/** 记录一批拖延条目。 */
export async function recordProcrastinations(client, procState, entries) {
  if (entries.length === 0) return 0
  return client.batchCreateRecords(procState.appToken, procState.tableId, entries)
}

/** 读全部拖延记录。 */
export async function listProcrastinations(client, procState) {
  return client.searchRecords(procState.appToken, procState.tableId)
}

/**
 * 应用打卡：更新完成状态、记录拖延、按策略顺延任务。
 * @param client - 飞书客户端
 * @param tasks - 当前总览任务数组（含 recordId/date/startAt/endAt）
 * @param items - [{recordId, completed, reason}]
 * @param strategy - 'nextday'（今日未完成排到明天空闲时段）| 'postpone'（按清单整体延后，含今天）
 * @param tomorrowSlots - nextday 时用户填写的明天空闲时段 [{start, end}]
 * @param overview - { appToken, tableId }
 * @param procState - 拖延记录表坐标
 * @returns 更新条数与新日期
 */
export async function applyCheckin(client, { tasks, items, strategy, overview, procState, tomorrowSlots = [] }) {
  const today = localYMD()
  const tomorrow = addDays(today, 1)
  const byId = new Map(tasks.map(t => [t.recordId, t]))
  const entries = []
  const strategyLabel = strategy === 'postpone' ? '按清单整体延后（含今天）' : '排到明天空闲时段'
  let moved = 0

  const completedIds = new Set()
  const unfinished = []
  for (const item of items) {
    const task = byId.get(item.recordId)
    if (task === undefined) continue
    if (item.completed === true) completedIds.add(task.recordId)
    else unfinished.push({ item, task })
  }

  // 先计算要移动的任务并确认能排下，再开始写飞书，避免只改一半
  let moves = []
  if (strategy === 'nextday') {
    const moveTasks = unfinished
      .filter(({ task }) => task.date !== null && msToYMD(task.date) === today)
      .map(({ task }) => task)
    if (moveTasks.length > 0) {
      moves = allocateNextdayMoves({ tasks, moveTasks, slots: tomorrowSlots, ymd: tomorrow })
    }
  } else {
    const todayUnfinished = unfinished.filter(({ task }) => task.date !== null && msToYMD(task.date) === today)
    const affectedLists = new Set(todayUnfinished.map(({ task }) => task.list))
    const toMove = tasks.filter((task) => {
      if (!affectedLists.has(task.list)) return false
      if (completedIds.has(task.recordId)) return false
      if (task.status === '已完成') return false
      if (task.date === null) return false
      return msToYMD(task.date) >= today
    })
    moves = toMove.map((task) => ({
      task,
      date: task.date + DAY_MS,
      startAt: typeof task.startAt === 'number' ? task.startAt + DAY_MS : null,
      endAt: typeof task.endAt === 'number' ? task.endAt + DAY_MS : null,
    }))
  }

  for (const item of items) {
    const task = byId.get(item.recordId)
    if (task === undefined) continue
    if (item.completed === true) {
      const fields = { 状态: '已完成' }
      // 首次标记完成时留痕；已经完成且有时间的不覆盖
      if (task.status !== '已完成' || typeof task.completedAt !== 'number') fields.完成时间 = Date.now()
      await client.updateRecord(overview.appToken, overview.tableId, item.recordId, fields)
      continue
    }
    entries.push({
      任务: task.title,
      任务编号: task.code,
      所属清单: task.list,
      计划日期: task.date === null ? '' : msToYMD(task.date),
      原因: String(item.reason ?? '').trim(),
      处理方式: strategyLabel,
      记录时间: `${today} ${localHHMM()}`,
    })
    if ((item.reason !== undefined && String(item.reason).trim() !== '') || task.status === '已完成') {
      await client.updateRecord(overview.appToken, overview.tableId, item.recordId, { 状态: '未开始', 完成时间: null })
    }
  }

  for (const move of moves) {
    const fields = { 计划日期: move.date }
    // 第一次顺延时记下原计划日期：之后「今日完成情况」与完成比例仍按它归属
    if (typeof move.task.originalDate !== 'string' || move.task.originalDate === '') {
      fields.原计划日期 = msToYMD(move.task.date)
    }
    if (move.startAt !== null) fields.开始时刻 = move.startAt
    if (move.endAt !== null) fields.结束时刻 = move.endAt
    await client.updateRecord(overview.appToken, overview.tableId, move.task.recordId, fields)
    moved += 1
  }

  const recorded = await recordProcrastinations(client, procState, entries)
  return { recorded, moved, strategyLabel, today, tomorrow }
}

/** 提醒文案。 */
export function buildReminderText(tasks, today = localYMD()) {
  const todays = tasks.filter(t => t.date !== null && msToYMD(t.date) === today)
  const undone = todays.filter(t => t.status !== '已完成')
  const lines = []
  lines.push(`【今晚 22:00 提醒】${today}`)
  lines.push(`今日任务 ${todays.length} 项，已完成 ${todays.length - undone.length} 项，未完成 ${undone.length} 项。`)
  if (undone.length > 0) {
    lines.push('未完成：')
    for (const task of undone.slice(0, 10)) lines.push(`  · ${task.code} ${task.title}`)
    if (undone.length > 10) lines.push(`  … 还有 ${undone.length - 10} 项`)
    lines.push('请打开 DSH 的「任务清单」→「完成进度」→「今日完成情况」，说明原因并选择：把未完成任务排到明天空闲时段，或按清单整体延后一天。')
  } else {
    lines.push('今天的任务都完成了，做得好。')
  }
  return lines.join('\n')
}

/** 基于拖延记录做简单统计与建议。 */
export function summarizeProcrastinations(items) {
  const rows = items.map((item) => {
    const f = item.fields ?? {}
    const text = v => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(x => x?.text ?? '').join('') : '')
    return {
      task: text(f.任务),
      code: text(f.任务编号),
      list: text(f.所属清单),
      date: text(f.计划日期),
      reason: text(f.原因),
      strategy: text(f.处理方式),
      at: text(f.记录时间),
    }
  })
  const total = rows.length
  const reasonCount = new Map()
  for (const row of rows) {
    const key = row.reason.trim() === '' ? '未填写原因' : row.reason.trim()
    reasonCount.set(key, (reasonCount.get(key) ?? 0) + 1)
  }
  const topReasons = [...reasonCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  const today = localYMD()
  const last7 = []
  for (let i = 6; i >= 0; i -= 1) {
    const day = addDays(today, -i)
    last7.push({ date: day, count: rows.filter(r => r.date === day).length })
  }
  const suggestions = []
  const joined = rows.map(r => r.reason).join(' ')
  if (/时间|来不及|太忙|没空/.test(joined)) suggestions.push('多次出现「时间不够」：建议把单个任务调细一档，或把学习时段拆成两段。')
  if (/难|不会|看不懂|不理解/.test(joined)) suggestions.push('多次出现「太难/看不懂」：建议先补前置知识点，或把任务拆成更小的步骤。')
  if (/累|困|拖延|不想/.test(joined)) suggestions.push('多次出现「累/不想做」：建议把最不想做的任务安排到精力最好的时段，并先做 5 分钟启动。')
  if (total === 0) suggestions.push('还没有拖延记录，继续坚持。')
  else if (suggestions.length === 0) suggestions.push('记录还不多，先坚持记录一两周，再根据原因调整安排。')
  return { total, topReasons, last7, suggestions, rows }
}
