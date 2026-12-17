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
import { formatHHMM, parseHHMM } from './model.js'

const FIELD_TYPE = { TEXT: 1, NUMBER: 2, SINGLE_SELECT: 3 }

/** 时刻字段的日期格式：带时分，日历/甘特的日视图与周视图才放得下事项。 */
const DATETIME_FORMATTER = 'yyyy/MM/dd HH:mm'

/** 本地时区偏移（分钟），默认 +08:00；日期字段存的是绝对毫秒。 */
const TZ_OFFSET_MINUTES = Number(process.env.FEISHU_TZ_OFFSET_MINUTES ?? 480)

/**
 * 总览表字段定义（顺序即列顺序）。
 *
 * 列顺序要求：状态↔清单ID、优先级↔任务编号 互换；完成时间↔内容范围 互换。
 * 注意：飞书开放接口无法调整「已存在字段」的元数据顺序，只能通过
 * 「视图 visible_fields」调整显示顺序；这里的顺序只决定新建表时字段的创建顺序。
 */
const OVERVIEW_FIELDS = [
  { name: '任务', type: FIELD_TYPE.TEXT },
  { name: '所属清单', type: FIELD_TYPE.TEXT },
  { name: '状态', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '未开始' }, { name: '进行中' }, { name: '已完成' }] } },
  { name: '内容范围', type: FIELD_TYPE.TEXT },
  { name: '优先级', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '必做' }, { name: '可选' }] } },
  // 四象限：发布/录入时按优先级与计划日期自动给出初值，拖拽后写回覆盖
  { name: '象限', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '重要且紧急' }, { name: '重要不紧急' }, { name: '紧急不重要' }, { name: '不重要不紧急' }] } },
  // 清单级开关：大型清单可选择不加入四象限看板
  { name: '纳入四象限', type: FIELD_TYPE.SINGLE_SELECT, property: { options: [{ name: '是' }, { name: '否' }] } },
  // 日期类型：按天分组/排序用
  { name: '计划日期', type: 5, property: { date_formatter: 'yyyy/MM/dd', auto_fill: false } },
  { name: '耗时(分钟)', type: FIELD_TYPE.NUMBER },
  // 任务完成时写入：用于复盘统计（按日/周/月统计完成量）与已完成清单
  { name: '完成时间', type: 5, property: { date_formatter: DATETIME_FORMATTER, auto_fill: false } },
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
  // 会话待确认 / 快速录入时保留的补充说明
  { name: '备注', type: FIELD_TYPE.TEXT },
]

export const OVERVIEW_APP_NAME = '任务清单总览'
/** 历史名称：仍被识别，避免旧表被当成"找不到"而重复新建。 */
export const OVERVIEW_APP_LEGACY_NAMES = ['00-系列总览']
export const CALENDAR_VIEW_NAME = '任务日历'
export const QUADRANT_VIEW_NAME = '四象限'
export const REVIEW_VIEW_NAME = '复盘'
export const DASHBOARD_NAME = '完成进度'
export const STATUS_RING_NAME = '任务进度总览'
export const QUADRANT_RING_NAME = '象限分布'
export const REVIEW_RING_NAME = '已完成象限分布'

/** 任务状态取值（与飞书单选选项一致）。 */
export const STATUS_VALUES = ['未开始', '进行中', '已完成']

/** 四象限取值（与飞书「象限」单选选项一致）。 */
export const QUADRANT_VALUES = ['重要且紧急', '重要不紧急', '紧急不重要', '不重要不紧急']

/** 快速录入与会话待办默认进入的清单。 */
export const INBOX_LIST_NAME = '临时任务'
export const QUADRANT_FIELD = '象限'
export const IN_QUADRANT_FIELD = '纳入四象限'

/** 当前本地日期 YYYY-MM-DD（与 daily.js 的 localYMD 保持一致）。 */
export function todayYMD(now = Date.now()) {
  const date = new Date(Number(now) + TZ_OFFSET_MINUTES * 60_000)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/** 任意毫秒时间戳 → 本地 YYYY-MM-DD。 */
function millisToYMD(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const date = new Date(value + TZ_OFFSET_MINUTES * 60_000)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/**
 * 四象限自动判定：必做 = 重要；计划日期 ≤ 今天（或已逾期）= 紧急。
 * 没有计划日期的任务按不紧急处理。
 * @returns 中文象限名
 */
export function deriveQuadrant({ important, date, now = Date.now() }) {
  const urgent = typeof date === 'number' && Number.isFinite(date)
    && millisToYMD(date) !== '' && millisToYMD(date) <= todayYMD(now)
  if (important && urgent) return '重要且紧急'
  if (important) return '重要不紧急'
  if (urgent) return '紧急不重要'
  return '不重要不紧急'
}

/** 把任意输入的象限值规范化为 QUADRANT_VALUES 中的值；非法返回空串。 */
export function normalizeQuadrant(value) {
  return typeof value === 'string' && QUADRANT_VALUES.includes(value) ? value : ''
}

/** 按记录里的优先级 / 计划日期推导象限（优先级是中文单选值）。 */
export function deriveQuadrantFromFields(fields, now = Date.now()) {
  const important = textOf(fields?.优先级) === '必做'
  const date = typeof fields?.计划日期 === 'number' ? fields.计划日期 : undefined
  return deriveQuadrant({ important, date, now })
}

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
    const dayMillis = entry !== undefined && entry.date !== '' ? dateToMillis(entry.date) : undefined
    fields.象限 = deriveQuadrant({ important: task.priority === 'must', date: dayMillis })
    fields[IN_QUADRANT_FIELD] = plan.includeInQuadrant === false ? '否' : '是'
    if (entry !== undefined && entry.date !== '') {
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
  const previous = existing.filter(item => textOf(item.fields?.清单ID) === listId)
  // 重新发布同一清单时，按任务编号保留完成状态、完成时间、象限与原计划日期，避免完成留痕被重置
  const carried = new Map()
  for (const item of previous) {
    const code = textOf(item.fields?.任务编号)
    if (code === '') continue
    const state = textOf(item.fields?.状态)
    carried.set(code, {
      status: STATUS_VALUES.includes(state) ? state : '',
      completedAt: typeof item.fields?.完成时间 === 'number' ? item.fields.完成时间 : undefined,
      originalDate: textOf(item.fields?.原计划日期),
    })
  }
  const stale = previous.map(item => item.record_id)
  if (stale.length > 0) await client.batchDeleteRecords(appToken, tableId, stale)

  // 清掉默认表自带的空白占位行
  const items = await client.searchRecords(appToken, tableId)
  const blanks = items
    .filter(item => Object.keys(item.fields ?? {}).length === 0)
    .map(item => item.record_id)
  if (blanks.length > 0) await client.batchDeleteRecords(appToken, tableId, blanks)

  const records = buildOverviewRecords(plan, scheduled, listId)
  for (const record of records) {
    const old = carried.get(record.任务编号)
    if (old === undefined) continue
    if (old.status !== '') record.状态 = old.status
    if (old.status === '已完成' && old.completedAt !== undefined) record.完成时间 = old.completedAt
    if (old.originalDate !== '') record.原计划日期 = old.originalDate
  }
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
 * 校正总览表格视图的列顺序：状态↔清单ID、优先级↔任务编号、完成时间↔内容范围。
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
 * 飞书端也提供「四象限」看板视图和「复盘」表格视图。
 * - 四象限：kanban 视图，按「象限」分栏，过滤掉已完成任务
 * - 复盘：grid 视图，只看已完成任务，按完成时间倒序
 */
export async function ensureReviewViews(client, appToken, tableId) {
  const views = await client.listViews(appToken, tableId)
  const result = { quadrantCreated: false, reviewCreated: false }
  const errors = []
  const failureOf = (error) => (error instanceof Error ? error.message : String(error))

  // 四象限看板
  let quadrant = views.find(item => item.name === QUADRANT_VIEW_NAME)
  if (quadrant === undefined) {
    quadrant = await client.createView(appToken, tableId, { name: QUADRANT_VIEW_NAME, type: 'kanban' })
    result.quadrantCreated = true
    await sleep(200)
  }
  const quadrantId = quadrant?.id
  if (typeof quadrantId === 'string' && quadrantId !== '') {
    try {
      await client.setViewGroup(appToken, tableId, quadrantId, [{ field: '象限', desc: false }])
    } catch (error) {
      errors.push(`四象限分组：${failureOf(error)}`)
    }
    try {
      await client.setViewFilter(appToken, tableId, quadrantId, {
        logic: 'and',
        conditions: [
          ['状态', '!=', '已完成'],
          [IN_QUADRANT_FIELD, '==', '是'],
        ],
      })
    } catch (error) {
      errors.push(`四象限筛选：${failureOf(error)}`)
    }
    try {
      await client.setVisibleFields(appToken, tableId, quadrantId, [
        '任务', '所属清单', '状态', '内容范围', '优先级', '计划日期', '耗时(分钟)', '任务编号',
      ])
    } catch (error) {
      errors.push(`四象限字段：${failureOf(error)}`)
    }
  } else {
    errors.push('四象限视图创建后未返回 view id')
  }

  // 复盘表格
  let review = views.find(item => item.name === REVIEW_VIEW_NAME)
  if (review === undefined) {
    review = await client.createView(appToken, tableId, { name: REVIEW_VIEW_NAME, type: 'grid' })
    result.reviewCreated = true
    await sleep(200)
  }
  const reviewId = review?.id
  if (typeof reviewId === 'string' && reviewId !== '') {
    try {
      await client.setViewFilter(appToken, tableId, reviewId, {
        logic: 'and',
        conditions: [['状态', '==', '已完成']],
      })
    } catch (error) {
      errors.push(`复盘筛选：${failureOf(error)}`)
    }
    try {
      await client.setViewSort(appToken, tableId, reviewId, [{ field: '完成时间', desc: true }])
    } catch (error) {
      errors.push(`复盘排序：${failureOf(error)}`)
    }
    try {
      await client.setVisibleFields(appToken, tableId, reviewId, [
        '任务', '所属清单', '内容范围', '优先级', '象限', '计划日期', '耗时(分钟)', '完成时间', '任务编号',
      ])
    } catch (error) {
      errors.push(`复盘字段：${failureOf(error)}`)
    }
  } else {
    errors.push('复盘视图创建后未返回 view id')
  }

  if (errors.length > 0) throw new Error(errors.join('；'))
  return result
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
  quadrantRingName = QUADRANT_RING_NAME,
  reviewRingName = REVIEW_RING_NAME,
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

  if (!existing.has(quadrantRingName)) {
    await client.createDashboardBlock(appToken, dashboardId, {
      name: quadrantRingName,
      type: 'ring',
      data_config: {
        table_name: tableName,
        count_all: true,
        group_by: [{ field_name: '象限', mode: 'integrated' }],
      },
    })
    created.push(quadrantRingName)
    await sleep(150)
  }

  if (!existing.has(reviewRingName)) {
    await client.createDashboardBlock(appToken, dashboardId, {
      name: reviewRingName,
      type: 'ring',
      data_config: {
        table_name: tableName,
        count_all: true,
        group_by: [{ field_name: '象限', mode: 'integrated' }],
        filter: {
          conjunction: 'and',
          conditions: [{ field_name: '状态', operator: 'is', value: '已完成' }],
        },
      },
    })
    created.push(reviewRingName)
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
    const date = typeof fields.计划日期 === 'number' ? fields.计划日期 : null
    const priority = textOf(fields.优先级)
    const explicitQuadrant = normalizeQuadrant(textOf(fields.象限))
    const quadrant = explicitQuadrant !== ''
      ? explicitQuadrant
      : deriveQuadrant({ important: priority === '必做', date })
    tasks.push({
      recordId: item.record_id,
      code,
      title,
      list: textOf(fields.所属清单),
      listId: textOf(fields.清单ID),
      minutes: Number(fields['耗时(分钟)'] ?? 0),
      contentRange: textOf(fields.内容范围),
      priority,
      quadrant,
      inQuadrant: textOf(fields.纳入四象限) !== '否',
      status: STATUS_VALUES.includes(status) ? status : '未开始',
      completedAt: typeof fields.完成时间 === 'number' ? fields.完成时间 : null,
      goal: textOf(fields.完成标志),
      knowledge: textOf(fields.知识点),
      selfTest: textOf(fields.自测题),
      dependsOn: textOf(fields.依赖),
      steps: textOf(fields.执行步骤),
      review: textOf(fields.复习节点),
      deliverable: textOf(fields.交付物),
      acceptance: textOf(fields.验收标准),
      risks: textOf(fields.风险),
      date,
      originalDate: textOf(fields.原计划日期),
      startAt: typeof fields.开始时刻 === 'number' ? fields.开始时刻 : null,
      endAt: typeof fields.结束时刻 === 'number' ? fields.结束时刻 : null,
      note: textOf(fields.备注),
    })
  }
  tasks.sort((a, b) => (a.startAt ?? Number.MAX_SAFE_INTEGER) - (b.startAt ?? Number.MAX_SAFE_INTEGER)
    || a.code.localeCompare(b.code))
  return tasks
}

/**
 * 回写单条任务的状态到总览表。
 * 状态变成「已完成」时写入当前时间（完成留痕）；重新打开时清空完成时间。
 */
export async function setOverviewTaskStatus(client, appToken, tableId, recordId, status, now = Date.now()) {
  if (!STATUS_VALUES.includes(status)) throw new Error(`非法状态：${String(status)}`)
  const fields = status === '已完成'
    ? { 状态: status, 完成时间: now }
    : { 状态: status, 完成时间: null }
  await client.updateRecord(appToken, tableId, recordId, fields)
  return { completedAt: status === '已完成' ? now : null }
}

/** 回写单条任务的四象限到总览表。 */
export async function setOverviewTaskQuadrant(client, appToken, tableId, recordId, quadrant) {
  const value = normalizeQuadrant(quadrant)
  if (value === '') throw new Error(`非法象限：${String(quadrant)}`)
  return client.updateRecord(appToken, tableId, recordId, { [QUADRANT_FIELD]: value })
}

/**
 * 在总览表里新建一条「临时任务」任务（一句话录入 / 会话待确认转待办）。
 * 只写总览表，不新建清单表。
 */
export async function createInboxTask(client, appToken, tableId, input, now = Date.now()) {
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  if (title === '') throw new Error('任务标题不能为空')

  const rawPriority = input?.priority
  const priority = rawPriority === 'must' || rawPriority === '必做'
    ? '必做'
    : (rawPriority === 'optional' || rawPriority === '可选' ? '可选' : '可选')

  let dayMillis
  let date = ''
  if (typeof input?.date === 'string' && input.date.trim() !== '') {
    date = input.date.trim()
    dayMillis = dateToMillis(date)
    if (dayMillis === undefined) throw new Error(`日期不合法：${date}`)
  }

  let minutes = Number(input?.minutes)
  if (!Number.isFinite(minutes) || minutes <= 0) minutes = 30
  minutes = Math.round(minutes)

  let start = ''
  let end = ''
  const startMin = typeof input?.start === 'string' ? parseHHMM(input.start.trim()) : null
  const endMin = typeof input?.end === 'string' ? parseHHMM(input.end.trim()) : null
  if (startMin !== null) {
    start = formatHHMM(startMin)
    if (endMin !== null && endMin > startMin) {
      minutes = endMin - startMin
      end = formatHHMM(endMin)
    } else {
      end = formatHHMM(Math.min(startMin + minutes, 23 * 60 + 59))
    }
  } else if (endMin !== null) {
    throw new Error('填写结束时间前需要先填写开始时间')
  }

  const quadrant = normalizeQuadrant(input?.quadrant)
    || deriveQuadrant({ important: priority === '必做', date: dayMillis })

  // 编号用 Q 前缀，避免与模型生成的 T1/T2 冲突；取现有最大 Qn + 1。
  const existing = await listOverviewTasks(client, appToken, tableId)
  let maxQ = 0
  for (const task of existing) {
    const match = /^Q(\d+)$/u.exec(task.code)
    if (match !== null) maxQ = Math.max(maxQ, Number(match[1]))
  }
  const code = `Q${maxQ + 1}`
  const today = todayYMD(now)

  const fields = {
    任务: title,
    所属清单: INBOX_LIST_NAME,
    清单ID: `${INBOX_LIST_NAME}@${today}`,
    任务编号: code,
    '耗时(分钟)': minutes,
    内容范围: typeof input?.contentRange === 'string' ? input.contentRange.trim() : '',
    优先级: priority,
    状态: '未开始',
    象限: quadrant,
    [IN_QUADRANT_FIELD]: '是',
    备注: typeof input?.note === 'string' ? input.note.trim() : '',
  }
  if (dayMillis !== undefined) {
    fields.计划日期 = dayMillis
    if (start !== '') {
      const startMillis = localDateTimeToMillis(date, start)
      if (startMillis !== undefined) fields.开始时刻 = startMillis
    }
    if (end !== '') {
      const endMillis = localDateTimeToMillis(date, end)
      if (endMillis !== undefined) fields.结束时刻 = endMillis
    }
  }

  await client.batchCreateRecords(appToken, tableId, [fields])
  return { code, quadrant, priority, date, start, end, minutes }
}
