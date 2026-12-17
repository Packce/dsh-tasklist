/**
 * dsh-tasklist —— 系列总览。
 *
 * 在目标文件夹里维护一份「总览」多维表格：
 *  - 把每一次发布的清单任务汇总进同一张表，用「所属清单」区分
 *  - 计划日期用真正的日期类型，供日历视图使用
 *  - 视图与仪表盘另行创建（需要 base:view:write_only / base:dashboard:create）
 *
 * 同一份清单重复发布会先删除旧记录再写入，保证幂等。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const FIELD_TYPE = { TEXT: 1, NUMBER: 2, SINGLE_SELECT: 3 }

/** 时刻字段的日期格式：带时分，日历/甘特的日视图与周视图才放得下事项。 */
const DATETIME_FORMATTER = 'yyyy/MM/dd HH:mm'

/** 本地时区偏移（分钟），默认 +08:00；日期字段存的是绝对毫秒。 */
const TZ_OFFSET_MINUTES = Number(process.env.FEISHU_TZ_OFFSET_MINUTES ?? 480)

/**
 * 总览表字段定义（顺序即列顺序）。
 *
 * 列顺序要求：状态↔清单ID、优先级↔任务编号 互换。
 * 注意：飞书开放接口无法调整「已存在字段」的元数据顺序，只能通过
 * 「视图 visible_fields」调整显示顺序；这里的顺序只决定新建表时字段的创建顺序。
 */
const OVERVIEW_FIELDS = [
  { name: '任务', type: FIELD_TYPE.TEXT },
  { name: '所属清单', type: FIELD_TYPE.TEXT },
  { name: '状态', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '未开始' }, { name: '进行中' }, { name: '已完成' }] } },
  { name: '优先级', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '必做' }, { name: '可选' }] } },
  // 日期类型：按天分组/排序用
  { name: '计划日期', type: 5, property: { date_formatter: 'yyyy/MM/dd', auto_fill: false } },
  { name: '耗时(分钟)', type: FIELD_TYPE.NUMBER },
  { name: '内容范围', type: FIELD_TYPE.TEXT },
  { name: '任务编号', type: FIELD_TYPE.TEXT },
  { name: '清单ID', type: FIELD_TYPE.TEXT },
  { name: '完成标志', type: FIELD_TYPE.TEXT },
  // 时刻类型：日历视图的 timebar 绑这两个字段
  { name: '开始时刻', type: 5, property: { date_formatter: DATETIME_FORMATTER, auto_fill: false } },
  { name: '结束时刻', type: 5, property: { date_formatter: DATETIME_FORMATTER, auto_fill: false } },
  // 供 DSH 端「复习」按钮与详情弹窗直接取用，避免跨表解析备注
  { name: '知识点', type: FIELD_TYPE.TEXT },
  { name: '自测题', type: FIELD_TYPE.TEXT },
  { name: '依赖', type: FIELD_TYPE.TEXT },
  { name: '执行步骤', type: FIELD_TYPE.TEXT },
  { name: '复习节点', type: FIELD_TYPE.TEXT },
  { name: '交付物', type: FIELD_TYPE.TEXT },
  { name: '验收标准', type: FIELD_TYPE.TEXT },
  { name: '风险', type: FIELD_TYPE.TEXT },
  // 顺延后记录最初归属日期：统计「本日/本周/本月完成比例」与今日完成情况仍按它算
  { name: '原计划日期', type: FIELD_TYPE.TEXT },
]

export const OVERVIEW_APP_NAME = '任务清单总览'
/** 历史名称：仍被识别，避免旧表被当成"找不到"而重复新建。 */
export const OVERVIEW_APP_LEGACY_NAMES = ['00-系列总览']
export const CALENDAR_VIEW_NAME = '任务日历'
export const DASHBOARD_NAME = '完成进度'
export const STATUS_RING_NAME = '任务进度总览'

/** 任务状态取值（与飞书单选选项一致）。 */
export const STATUS_VALUES = ['未开始', '进行中', '已完成']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 总览表状态文件（非敏感，存 app_token 以便跨次复用）。 */
function statePath() {
  const override = (process.env.FEISHU_TASKLIST_STATE_DIR ?? '').trim()
  if (override !== '') return join(override, 'overview.json')
  const home = (process.env.DSH_HOME ?? '').trim()
  const dir = home !== '' ? join(home, 'tasklist') : join(homedir(), '.dsh', 'tasklist')
  return join(dir, 'overview.json')
}

/** 读取已保存的总览表坐标。 */
export async function loadOverviewState() {
  try {
    const raw = await readFile(statePath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.appToken === 'string' && parsed.appToken !== '') return parsed
  } catch {
    // 首次运行或文件损坏，按未初始化处理
  }
  return null
}

/** 保存总览表坐标。 */
export async function saveOverviewState(state) {
  const path = statePath()
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return path
}

/** 记录里的文本字段值可能是字符串，也可能是 [{text,type}] 数组。 */
function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => (typeof item?.text === 'string' ? item.text : '')).join('')
  return ''
}

/** 保证总览表存在，返回 app_token 与 table_id。 */
export async function ensureOverviewApp(client, { folderToken } = {}) {
  const saved = await loadOverviewState()
  if (saved !== null) {
    try {
      // 校验还能访问；失败则重建
      await client.listFields(saved.appToken, saved.tableId)
      // 历史版本建的表名是旧名称，这里顺带改成当前名称
      try {
        if (typeof folderToken === 'string' && folderToken !== '') {
          const files = await client.listFolderFiles(folderToken)
          const hit = files.find(f => f.token === saved.appToken)
          if (hit !== undefined && hit.name !== OVERVIEW_APP_NAME) {
            await client.renameBitable(saved.appToken, OVERVIEW_APP_NAME)
          }
        }
      } catch {
        // 改名失败不影响使用
      }
      return { ...saved, created: false, statePath: statePath() }
    } catch {
      // 表格被删除或权限变化，落到重建分支
    }
  }

  const created = await client.createBitable({ name: OVERVIEW_APP_NAME, folderToken })
  const state = {
    appToken: created.appToken,
    tableId: created.tableId,
    url: created.url,
    createdAt: new Date().toISOString(),
  }
  const path = await saveOverviewState(state)
  return { appToken: state.appToken, tableId: state.tableId, url: state.url, created: true, statePath: path }
}

/**
 * 保证总览表字段齐备，并清掉默认占位列。
 */
export async function ensureOverviewFields(client, appToken, tableId) {
  const existing = await client.listFields(appToken, tableId)
  const byName = new Map(existing.map(field => [field.field_name, field]))
  const primary = existing.find(field => field.is_primary === true) ?? existing[0]

  if (primary !== undefined && primary.field_name !== '任务') {
    await client.updateField(appToken, tableId, primary.field_id, { name: '任务', type: FIELD_TYPE.TEXT })
    byName.delete(primary.field_name)
    byName.set('任务', { ...primary, field_name: '任务' })
  }

  const keep = new Set(OVERVIEW_FIELDS.map(field => field.name))
  for (const field of existing) {
    if (field.is_primary === true) continue
    if (keep.has(field.field_name)) continue
    try {
      await client.deleteField(appToken, tableId, field.field_id)
      byName.delete(field.field_name)
      await sleep(120)
    } catch {
      // 删不掉就留着，不影响主流程
    }
  }

  for (const field of OVERVIEW_FIELDS) {
    if (byName.has(field.name)) continue
    await client.createField(appToken, tableId, field)
    byName.set(field.name, field)
    await sleep(120)
  }

  // 给「状态」配语义化颜色：未开始=灰，进行中=橙，已完成=绿。
  // 环形图的分段配色直接取自选项颜色，所以这一步决定了看板观感。
  try {
    const refreshed = await client.listFields(appToken, tableId)
    const status = refreshed.find(field => field.field_name === '状态')
    if (status !== undefined && typeof status.field_id === 'string') {
      await client.updateSelectFieldColors(appToken, tableId, status.field_id, {
        name: '状态',
        multiple: false,
        options: [
          { name: '未开始', hue: 'Gray', lightness: 'Light' },
          { name: '进行中', hue: 'Orange', lightness: 'Light' },
          { name: '已完成', hue: 'Green', lightness: 'Light' },
        ],
      })
    }
  } catch {
    // 缺 base:field:update 时配色保持默认，不影响主流程
  }

  return byName
}

/** 清单的稳定标识：同一标题 + 起始日期视为同一份清单。 */
export function listIdOf(plan) {
  return `${plan.title}@${plan.startDate}`
}

/** YYYY-MM-DD → 飞书日期字段需要的毫秒时间戳（UTC 零点，仅按天使用）。 */
function dateToMillis(ymd) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(ymd)
  if (match === null) return undefined
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

/**
 * 「YYYY-MM-DD + HH:MM（本地时间）」→ 绝对毫秒。
 * 日历/甘特按绝对时刻定位，必须带上时区偏移，否则日视图中会错位 8 小时。
 */
export function localDateTimeToMillis(ymd, hhmm) {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(ymd ?? '')
  const tm = /^(\d{1,2}):(\d{2})$/u.exec(hhmm ?? '')
  if (dm === null || tm === null) return undefined
  return Date.UTC(
    Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]),
    Number(tm[1]), Number(tm[2]),
  ) - TZ_OFFSET_MINUTES * 60_000
}

/** 把一份清单的任务写成总览表记录。 */
function buildOverviewRecords(plan, scheduled, listId) {
  const byTask = new Map(scheduled.entries.map(entry => [entry.task.id, entry]))
  return plan.tasks.map((task) => {
    const entry = byTask.get(task.id)
    const fields = {
      任务: task.title,
      所属清单: plan.title,
      清单ID: listId,
      任务编号: task.id,
      '耗时(分钟)': task.minutes,
      内容范围: task.contentRange,
      优先级: task.priority === 'must' ? '必做' : '可选',
      状态: '未开始',
      完成标志: task.goal,
      知识点: task.knowledge.join('；'),
      自测题: task.selfTest.join('；'),
      依赖: task.dependsOn.join('、'),
      执行步骤: task.steps.join(' → '),
      复习节点: task.review.join('；'),
      交付物: task.deliverable,
      验收标准: task.acceptance.join('；'),
      风险: task.risks.join('；'),
    }
    if (entry !== undefined && entry.date !== '') {
      const dayMillis = dateToMillis(entry.date)
      if (dayMillis !== undefined) fields.计划日期 = dayMillis
      const startMillis = localDateTimeToMillis(entry.date, entry.start)
      const endMillis = localDateTimeToMillis(entry.date, entry.end)
      if (startMillis !== undefined) fields.开始时刻 = startMillis
      if (endMillis !== undefined) fields.结束时刻 = endMillis
    }
    return fields
  })
}

/**
 * 同步一份清单到总览表：先删除同一清单的旧记录，再写入新记录。
 * @returns 写入的记录数
 */
export async function syncOverviewRecords(client, appToken, tableId, plan, scheduled, listId) {
  // 幂等：清掉同一份清单的历史记录
  const existing = await client.searchRecords(appToken, tableId)
  const stale = existing
    .filter(item => textOf(item.fields?.清单ID) === listId)
    .map(item => item.record_id)
  if (stale.length > 0) await client.batchDeleteRecords(appToken, tableId, stale)

  // 清掉默认表自带的空白占位行
  const items = await client.searchRecords(appToken, tableId)
  const blanks = items
    .filter(item => Object.keys(item.fields ?? {}).length === 0)
    .map(item => item.record_id)
  if (blanks.length > 0) await client.batchDeleteRecords(appToken, tableId, blanks)

  const records = buildOverviewRecords(plan, scheduled, listId)
  return client.batchCreateRecords(appToken, tableId, records)
}

/** 取总览表里出现过的所有清单名（用于给每个清单建一个进度环形图）。 */
export async function listDistinctLists(client, appToken, tableId) {
  const items = await client.searchRecords(appToken, tableId)
  const names = new Set()
  for (const item of items) {
    const name = textOf(item.fields?.所属清单)
    if (name !== '') names.add(name)
  }
  return [...names]
}

/** 环形图 component 用的短名：《xxx》… → xxx。 */
function shortName(listName) {
  const quoted = /《([^》]+)》/u.exec(listName)
  if (quoted !== null) return quoted[1].slice(0, 16)
  return listName.replace(/ · (学习|工作)清单$/u, '').slice(0, 16)
}

/**
 * 确保日历视图存在，并把时间轴绑到「开始时刻/结束时刻」。
 *
 * timebar 绑定带时分的日期字段后，日视图/周视图才会把任务画在时间轴上；
 * 只绑纯日期字段时，任务会全天候浮在顶部，日视图中看不到具体时段。
 */
export async function ensureCalendarView(client, appToken, tableId, viewName = CALENDAR_VIEW_NAME) {
  const views = await client.listViews(appToken, tableId)
  let view = views.find(item => item.name === viewName)
  let created = false
  if (view === undefined) {
    view = await client.createView(appToken, tableId, { name: viewName, type: 'calendar' })
    created = true
  }
  const viewId = view?.id
  if (typeof viewId === 'string' && viewId !== '') {
    try {
      await client.setViewTimebar(appToken, tableId, viewId, {
        startTime: '开始时刻',
        endTime: '结束时刻',
        title: '任务',
      })
    } catch {
      // 时间轴配置失败不影响视图本身，下一次发布会重试
    }
  }
  return created
}

/**
 * 表格视图的列顺序（与 OVERVIEW_FIELDS 一致）。
 * 飞书没有改「字段元数据顺序」的接口，但 base v3 的 view visible_fields 可以
 * 全量设置某个视图的字段显示顺序（数组顺序即列顺序）。
 */
export const GRID_VIEW_NAME = '表格'

/**
 * 校正总览表格视图的列顺序：状态↔清单ID、优先级↔任务编号。
 * 仅在当前顺序确实与期望不一致时才 PUT，避免每次发布都写一次视图配置。
 */
export async function ensureOverviewViewOrder(client, appToken, tableId, viewName = GRID_VIEW_NAME) {
  const views = await client.listViews(appToken, tableId)
  const view = views.find(item => item.name === viewName) ?? views.find(item => item.type === 'grid')
  const viewId = view?.id
  if (typeof viewId !== 'string' || viewId === '') return false
  const current = await client.getVisibleFields(appToken, tableId, viewId)
  if (current.length === 0) return false
  const wanted = OVERVIEW_FIELDS.map(field => field.name)
  // 只重排当前可见的字段：用户隐藏的列保持隐藏，不在期望列表里的自定义列接在末尾
  const visible = new Set(current)
  const target = [
    ...wanted.filter(name => visible.has(name)),
    ...current.filter(name => !wanted.includes(name)),
  ]
  if (target.length === current.length && target.every((name, index) => name === current[index])) {
    return false
  }
  await client.setVisibleFields(appToken, tableId, viewId, target)
  return true
}

/**
 * 确保仪表盘存在，并补齐「任务进度总览」与每个清单一个环形图。
 * 需要 base:dashboard:create / base:dashboard:read 权限。
 */
export async function ensureVisuals(client, {
  appToken,
  tableId,
  tableName,
  listNames = [],
  dashboardName = DASHBOARD_NAME,
  statusRingName = STATUS_RING_NAME,
}) {
  const viewCreated = await ensureCalendarView(client, appToken, tableId)

  const dashboards = await client.listDashboards(appToken)
  let dashboardId = dashboards.find(item => item.name === dashboardName)?.dashboard_id
  let dashboardCreated = false
  if (typeof dashboardId !== 'string' || dashboardId === '') {
    dashboardId = await client.createDashboard(appToken, dashboardName)
    dashboardCreated = true
  }

  const blocks = await client.listDashboardBlocks(appToken, dashboardId)
  const existing = new Set(blocks.map(block => block.name))
  const created = []

  if (!existing.has(statusRingName)) {
    await client.createDashboardBlock(appToken, dashboardId, {
      name: statusRingName,
      type: 'ring',
      data_config: {
        table_name: tableName,
        count_all: true,
        group_by: [{ field_name: '状态', mode: 'integrated' }],
      },
    })
    created.push(statusRingName)
    await sleep(150)
  }

  for (const listName of listNames) {
    const blockName = `${shortName(listName)} · 进度`
    if (existing.has(blockName)) continue
    await client.createDashboardBlock(appToken, dashboardId, {
      name: blockName,
      type: 'ring',
      data_config: {
        table_name: tableName,
        count_all: true,
        group_by: [{ field_name: '状态', mode: 'integrated' }],
        filter: {
          conjunction: 'and',
          conditions: [{ field_name: '所属清单', operator: 'is', value: listName }],
        },
      },
    })
    created.push(blockName)
    await sleep(150)
  }

  return { dashboardId, dashboardCreated, viewCreated, blocksCreated: created }
}

/**
 * 读总览表并归一化成 DSH 端可直接渲染的任务数组。
 * @returns 按开始时刻升序的任务列表（未排期的排在最后）
 */
export async function listOverviewTasks(client, appToken, tableId) {
  const items = await client.searchRecords(appToken, tableId)
  const tasks = []
  for (const item of items) {
    const fields = item.fields ?? {}
    const code = textOf(fields.任务编号)
    const title = textOf(fields.任务)
    if (code === '' && title === '') continue
    const status = textOf(fields.状态)
    tasks.push({
      recordId: item.record_id,
      code,
      title,
      list: textOf(fields.所属清单),
      minutes: Number(fields['耗时(分钟)'] ?? 0),
      contentRange: textOf(fields.内容范围),
      priority: textOf(fields.优先级),
      status: STATUS_VALUES.includes(status) ? status : '未开始',
      goal: textOf(fields.完成标志),
      knowledge: textOf(fields.知识点),
      selfTest: textOf(fields.自测题),
      dependsOn: textOf(fields.依赖),
      steps: textOf(fields.执行步骤),
      review: textOf(fields.复习节点),
      deliverable: textOf(fields.交付物),
      acceptance: textOf(fields.验收标准),
      risks: textOf(fields.风险),
      date: typeof fields.计划日期 === 'number' ? fields.计划日期 : null,
      originalDate: textOf(fields.原计划日期),
      startAt: typeof fields.开始时刻 === 'number' ? fields.开始时刻 : null,
      endAt: typeof fields.结束时刻 === 'number' ? fields.结束时刻 : null,
    })
  }
  tasks.sort((a, b) => (a.startAt ?? Number.MAX_SAFE_INTEGER) - (b.startAt ?? Number.MAX_SAFE_INTEGER)
    || a.code.localeCompare(b.code))
  return tasks
}

/** 回写单条任务的状态到总览表。 */
export async function setOverviewTaskStatus(client, appToken, tableId, recordId, status) {
  if (!STATUS_VALUES.includes(status)) throw new Error(`非法状态：${String(status)}`)
  return client.updateRecord(appToken, tableId, recordId, { 状态: status })
}
