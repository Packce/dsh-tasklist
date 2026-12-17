/**
 * dsh-tasklist —— 每日提醒与拖延记录。
 *
 * - 提醒：到点后通过应用机器人往群里发一条消息
 * - 打卡：把「今日未完成」的原因与处理方式写入「00-拖延记录」多维表格
 * - 延后：整体顺延（今天之后的任务 +1 天）或把今日未完成的挪到明天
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
 * @param strategy - 'nextday'（今日未完成挪到明天）| 'postpone'（后续所有任务 +1 天）
 * @param overview - { appToken, tableId }
 * @param procState - 拖延记录表坐标
 * @returns 更新条数与新日期
 */
export async function applyCheckin(client, { tasks, items, strategy, overview, procState }) {
  const today = localYMD()
  const tomorrow = addDays(today, 1)
  const byId = new Map(tasks.map(t => [t.recordId, t]))
  const entries = []
  const strategyLabel = strategy === 'postpone' ? '整体延后一天' : '顺延到下一天'
  let moved = 0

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

  // 顺延：需要移动的任务
  const toMove = []
  for (const task of tasks) {
    if (task.date === null) continue
    const day = msToYMD(task.date)
    const isToday = day === today
    if (strategy === 'nextday' && isToday) {
      const item = items.find(i => i.recordId === task.recordId)
      if (item !== undefined && item.completed === true) continue
      toMove.push(task)
    } else if (strategy === 'postpone' && day > today) {
      toMove.push(task)
    }
  }
  for (const task of toMove) {
    const fields = { 计划日期: task.date + DAY_MS }
    // 第一次顺延时记下原计划日期：之后「今日完成情况」与完成比例仍按它归属
    if (typeof task.originalDate !== 'string' || task.originalDate === '') {
      fields.原计划日期 = msToYMD(task.date)
    }
    if (task.startAt !== null) fields.开始时刻 = task.startAt + DAY_MS
    if (task.endAt !== null) fields.结束时刻 = task.endAt + DAY_MS
    await client.updateRecord(overview.appToken, overview.tableId, task.recordId, fields)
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
    lines.push('请打开 DSH 的「任务清单」→「完成进度」→「今日完成情况」，说明原因并选择：整体延后，或顺延到下一天。')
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
