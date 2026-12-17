/**
 * dsh-tasklist —— 发布编排。
 *
 * 把一份已确认的清单写成：
 *  1. 本地 Markdown 草稿（永远先落地，作为失败兜底）
 *  2. 飞书云文档（docx，markdown 转块写入）
 *  3. 飞书多维表格（一条任务一行）
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { FeishuClient, FeishuError } from './feishu.js'
import { renderDocument, humanMinutes } from './render.js'
import {
  ensureOverviewApp,
  ensureOverviewFields,
  ensureOverviewViewOrder,
  ensureReviewViews,
  ensureVisuals,
  listDistinctLists,
  listIdOf,
  syncOverviewRecords,
} from './overview.js'

/** 多维表格字段类型。 */
const FIELD_TYPE = { TEXT: 1, NUMBER: 2, SINGLE_SELECT: 3 }

/** 优先级 → 单选选项。 */
const PRIORITY_OPTIONS = [{ name: '必做' }, { name: '可选' }]
/** 状态 → 单选选项。 */
const STATUS_OPTIONS = [{ name: '未开始' }, { name: '进行中' }, { name: '已完成' }]

/** 目标字段定义（按顺序创建）。 */
const DESIRED_FIELDS = [
  { name: '任务编号', type: FIELD_TYPE.TEXT },
  { name: '任务', type: FIELD_TYPE.TEXT },
  { name: '耗时(分钟)', type: FIELD_TYPE.NUMBER },
  { name: '内容范围', type: FIELD_TYPE.TEXT },
  { name: '优先级', type: FIELD_TYPE.SINGLE_SELECT, property: { options: PRIORITY_OPTIONS } },
  { name: '依赖', type: FIELD_TYPE.TEXT },
  { name: '计划日期', type: FIELD_TYPE.TEXT },
  { name: '开始', type: FIELD_TYPE.TEXT },
  { name: '结束', type: FIELD_TYPE.TEXT },
  { name: '状态', type: FIELD_TYPE.SINGLE_SELECT, property: { options: STATUS_OPTIONS } },
  { name: '完成标志', type: FIELD_TYPE.TEXT },
  { name: '备注', type: FIELD_TYPE.TEXT },
]

/** 注册表回退结果缓存（短 TTL），既能避免频繁起子进程，又能让改动很快生效。 */
const registryCache = new Map()
const REGISTRY_TTL_MS = 10_000

/**
 * 读取一个环境变量：先读进程环境，缺失时在 Windows 上回退到用户级注册表。
 *
 * 绕开 Windows 的环境变量传播问题——用
 * `[Environment]::SetEnvironmentVariable(name, value, 'User')` 写入后，
 * 已经在运行的进程（以及从它派生的进程）不会回溯更新，导致 DSH 读不到
 * 新加的值。用户级注册表是同一份数据的权威来源。
 */
export function readEnvVar(name, env = process.env, { registryFallback = true } = {}) {
  const direct = (env[name] ?? '').trim()
  if (direct !== '') return direct
  if (!registryFallback || process.platform !== 'win32') return ''

  const cached = registryCache.get(name)
  if (cached !== undefined && Date.now() - cached.at < REGISTRY_TTL_MS) return cached.value
  let value = ''
  try {
    const output = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      // 变量不存在时 reg 会往 stderr 写中文错误，屏蔽掉以免污染宿主日志。
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of output.split(/\r?\n/u)) {
      if (!line.trim().startsWith(name)) continue
      // 形如：    FEISHU_APP_ID    REG_SZ    cli_xxx
      const parts = line.trim().split(/\s{2,}/u)
      value = (parts[parts.length - 1] ?? '').trim()
      break
    }
  } catch {
    value = ''
  }
  registryCache.set(name, { value, at: Date.now() })
  return value
}

/** 从环境变量读取配置（缺失时回退用户级注册表）。 */
export function readConfigFromEnv(env = process.env, options = {}) {
  const read = name => readEnvVar(name, env, options)
  return {
    appId: read('FEISHU_APP_ID'),
    appSecret: read('FEISHU_APP_SECRET'),
    folderToken: read('FEISHU_FOLDER_TOKEN'),
    baseUrl: read('FEISHU_BASE_URL') || 'https://open.feishu.cn',
    // 租户控制台域名，用于拼文档/表格链接；不同企业域名不同。
    webBase: read('FEISHU_WEB_BASE'),
    draftDir: read('FEISHU_TASKLIST_DRAFT_DIR'),
  }
}

/** 凭据引用名（与用户级/整机环境变量同名，便于从旧配置平滑迁移）。 */
export const CREDENTIAL_REFS = {
  appId: 'FEISHU_APP_ID',
  appSecret: 'FEISHU_APP_SECRET',
  folderToken: 'FEISHU_FOLDER_TOKEN',
  webBase: 'FEISHU_WEB_BASE',
  baseUrl: 'FEISHU_BASE_URL',
}

/**
 * 从 DSH 凭据服务解析飞书配置（界面配置的唯一来源）。
 * 凭据值永远不返回给浏览器，只在宿主内使用。
 */
export async function resolveCredentialConfig(credentials) {
  if (credentials === undefined || credentials === null) {
    throw new FeishuError('DSH 凭据服务不可用，无法读取飞书配置。')
  }
  const read = async (ref) => {
    try {
      const hit = await credentials.resolve(ref)
      return typeof hit?.value === 'string' ? hit.value.trim() : ''
    } catch {
      return ''
    }
  }
  const appId = await read(CREDENTIAL_REFS.appId)
  const appSecret = await read(CREDENTIAL_REFS.appSecret)
  const folderToken = await read(CREDENTIAL_REFS.folderToken)
  const baseUrl = (await read(CREDENTIAL_REFS.baseUrl)) || 'https://open.feishu.cn'
  const webBase = await read(CREDENTIAL_REFS.webBase)
  // 草稿目录不是凭据，仍可从环境读取
  const draftDir = readEnvVar('FEISHU_TASKLIST_DRAFT_DIR', process.env, { registryFallback: true })
  return { appId, appSecret, folderToken, baseUrl, webBase, draftDir }
}

/** 缺少凭据时给出可执行的修复说明。 */
export function assertCredentials(config) {
  const missing = []
  if (config.appId === '') missing.push('FEISHU_APP_ID')
  if (config.appSecret === '') missing.push('FEISHU_APP_SECRET')
  if (missing.length > 0) {
    throw new FeishuError(
      `飞书应用凭据未配置：缺少 ${missing.join('、')}。`
      + '请在 DSH 的「任务清单」面板 → 设置里填写 App ID 与 App Secret。',
    )
  }
  if (config.folderToken === '') {
    throw new FeishuError(
      '未配置目标文件夹 Token（FEISHU_FOLDER_TOKEN）。'
      + '请在「任务清单」面板 → 设置里填写；它是飞书云空间打开该文件夹时 URL 中 /drive/folder/ 之后的那一段。',
    )
  }
}

/** 文件名安全化。 */
function slugify(title) {
  return (title || 'tasklist')
    .replaceAll(/[\\/:*?"<>|\u0000-\u001f]/gu, '_')
    .replaceAll(/\s+/gu, '-')
    .slice(0, 60)
}

/** 本地草稿目录：显式配置 > DSH_HOME > ~/.dsh > 当前工作目录。 */
export function resolveDraftDir(configured, env = process.env) {
  if (typeof configured === 'string' && configured !== '') return resolve(configured)
  const home = (env.DSH_HOME ?? '').trim()
  if (home !== '') return join(home, 'tasklist-drafts')
  const userHome = homedir()
  if (typeof userHome === 'string' && userHome !== '') return join(userHome, '.dsh', 'tasklist-drafts')
  return join(process.cwd(), '.tasklist-drafts')
}

/** 本地草稿路径与写入。 */
export async function writeDraft(draftDir, plan, markdown) {
  const dir = resolveDraftDir(draftDir)
  await mkdir(dir, { recursive: true })
  const stamp = new Date().toISOString().replaceAll(/[:.]/gu, '-').slice(0, 19)
  const path = join(dir, `${slugify(plan.title)}-${stamp}.md`)
  await writeFile(path, markdown, 'utf8')
  return path
}

/**
 * 构建多维表格记录。
 * @param plan - 归一化后的 plan。
 * @param scheduled - 排期结果。
 */
function buildRecords(plan, scheduled) {
  const byTask = new Map(scheduled.entries.map(entry => [entry.task.id, entry]))
  return plan.tasks.map((task) => {
    const entry = byTask.get(task.id)
    const notes = []
    if (task.knowledge.length > 0) notes.push(`知识点：${task.knowledge.join('；')}`)
    if (task.selfTest.length > 0) notes.push(`自测：${task.selfTest.join('；')}`)
    if (task.review.length > 0) notes.push(`复习：${task.review.join('；')}`)
    if (task.deliverable !== '') notes.push(`交付物：${task.deliverable}`)
    if (task.acceptance.length > 0) notes.push(`验收：${task.acceptance.join('；')}`)
    if (task.risks.length > 0) notes.push(`风险：${task.risks.join('；')}`)
    if (task.steps.length > 0) notes.push(`步骤：${task.steps.join(' → ')}`)

    return {
      任务编号: task.id,
      任务: task.title,
      '耗时(分钟)': task.minutes,
      内容范围: task.contentRange,
      优先级: task.priority === 'must' ? '必做' : '可选',
      依赖: task.dependsOn.join('、'),
      计划日期: entry?.date ?? '',
      开始: entry?.start ?? '',
      结束: entry?.end ?? '',
      状态: '未开始',
      完成标志: task.goal,
      备注: notes.join(' | '),
    }
  })
}

/**
 * 确保多维表格具备目标字段，并清掉默认表自带的占位列。
 *
 * 飞书新建的多维表格默认表自带 `单选`、`日期`、`附件` 三个字段，
 * 我们一个都不用；留着只会让表格出现空白列。
 * @returns 最终字段名集合。
 */
async function ensureFields(client, appToken, tableId) {
  const existing = await client.listFields(appToken, tableId)
  const byName = new Map(existing.map(field => [field.field_name, field]))
  const primary = existing.find(field => field.is_primary === true) ?? existing[0]

  // 主字段必须存在且为文本；把它改名为「任务」。
  if (primary !== undefined && primary.field_name !== '任务') {
    try {
      await client.updateField(appToken, tableId, primary.field_id, { name: '任务', type: FIELD_TYPE.TEXT })
      byName.delete(primary.field_name)
      byName.set('任务', { ...primary, field_name: '任务' })
    } catch (error) {
      if (error instanceof FeishuError) {
        throw new FeishuError(`无法重命名多维表格主字段为「任务」：${error.message}`)
      }
      throw error
    }
  }

  // 删除不属于目标字段的残留列（跳过主字段）。
  const keep = new Set(['任务', ...DESIRED_FIELDS.map(field => field.name)])
  for (const field of existing) {
    if (field.is_primary === true) continue
    if (keep.has(field.field_name)) continue
    try {
      await client.deleteField(appToken, tableId, field.field_id)
      byName.delete(field.field_name)
      await sleep(120)
    } catch {
      // 删除失败不该让整次发布失败：最多留一列空白占位。
    }
  }

  for (const field of DESIRED_FIELDS) {
    if (byName.has(field.name)) continue
    await client.createField(appToken, tableId, field)
    byName.set(field.name, field)
    await sleep(120)
  }
  return byName
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 清掉默认数据表自带的空白占位记录。
 *
 * 飞书新建多维表格时，默认表会自带 10 条空行；不清掉的话会和真实任务
 * 混在一起，表格看起来像多了一倍的空记录。
 * @returns 删除的占位记录数。
 */
async function clearPlaceholderRecords(client, appToken, tableId) {
  const items = await client.searchRecords(appToken, tableId)
  const placeholders = items
    .filter(item => Object.keys(item.fields ?? {}).length === 0)
    .map(item => item.record_id)
  if (placeholders.length === 0) return 0
  await client.batchDeleteRecords(appToken, tableId, placeholders)
  return placeholders.length
}

/**
 * 发布一条清单到飞书。
 * @param plan - 归一化后的 plan。
 * @param scheduled - 排期结果。
 * @param warnings - 校验警告。
 * @param options - { env, signal, logger }
 */
export async function publishPlan(plan, scheduled, warnings, options = {}) {
  const config = options.config ?? readConfigFromEnv(options.env ?? process.env, {
    registryFallback: options.registryFallback !== false,
  })
  const markdown = renderDocument(plan, scheduled, warnings)

  // 永远先写本地草稿：飞书失败时用户仍有完整内容。
  let draftPath = ''
  let draftError
  try {
    draftPath = await writeDraft(config.draftDir, plan, markdown)
  } catch (error) {
    draftError = error
  }

  const result = {
    draftPath,
    documentUrl: '',
    bitableUrl: '',
    overviewUrl: '',
    recordCount: 0,
    blockCount: 0,
    partial: [],
    warnings: [...warnings],
  }

  if (draftError !== undefined) {
    result.partial.push(`本地草稿写入失败：${draftError instanceof Error ? draftError.message : String(draftError)}`)
  }

  const draftHint = draftPath === '' ? '' : `\n完整的 Markdown 草稿已保存在：${draftPath}`
  try {
    assertCredentials(config)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new FeishuError(`${message}${draftHint}`)
  }

  const client = new FeishuClient({
    appId: config.appId,
    appSecret: config.appSecret,
    baseUrl: config.baseUrl,
    webBase: config.webBase,
    signal: options.signal,
    logger: options.logger,
  })

  await client.ensureToken()

  // 1) 云文档
  try {
    const { documentId, url } = await client.createDocument({
      title: `${plan.title}`,
      folderToken: config.folderToken,
    })
    const converted = await client.convertMarkdown(markdown)
    result.blockCount = await client.insertBlocks(documentId, converted)
    result.documentUrl = url
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new FeishuError(`飞书云文档写入失败：${message}${draftHint}`)
  }

  // 2) 多维表格
  try {
    const { appToken, tableId, url } = await client.createBitable({
      name: `${plan.title} · 任务表`,
      folderToken: config.folderToken,
    })
    await ensureFields(client, appToken, tableId)
    // 默认表自带约 10 条空白占位行，先清掉再写真实记录。
    await clearPlaceholderRecords(client, appToken, tableId)
    const records = buildRecords(plan, scheduled)
    result.recordCount = await client.batchCreateRecords(appToken, tableId, records)
    result.bitableUrl = url
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result.partial.push(`多维表格写入失败：${message}`)
  }

  // 3) 系列总览（失败只记录，不影响本次产出）
  try {
    const overview = await ensureOverviewApp(client, { folderToken: config.folderToken })
    await ensureOverviewFields(client, overview.appToken, overview.tableId)
    // 把总览「表格」视图的列顺序校正为约定顺序（状态↔清单ID、优先级↔任务编号）
    try {
      await ensureOverviewViewOrder(client, overview.appToken, overview.tableId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.partial.push(`总览列顺序未校正：${message}`)
    }
    // 飞书端也维护「四象限」看板与「复盘」表格视图
    try {
      await ensureReviewViews(client, overview.appToken, overview.tableId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.partial.push(`四象限/复盘视图未就绪：${message}`)
    }
    await syncOverviewRecords(
      client,
      overview.appToken,
      overview.tableId,
      plan,
      scheduled,
      listIdOf(plan),
    )
    result.overviewUrl = overview.url ?? `${config.webBase || 'https://feishu.cn'}/base/${overview.appToken}`

    // 日历视图 + 仪表盘（需要 base:view:write_only / base:dashboard:create）
    try {
      const tables = await client.listTables(overview.appToken)
      const tableName = tables.find(item => item.table_id === overview.tableId)?.name ?? tables[0]?.name
      if (typeof tableName === 'string' && tableName !== '') {
        const listNames = await listDistinctLists(client, overview.appToken, overview.tableId)
        const visuals = await ensureVisuals(client, {
          appToken: overview.appToken,
          tableId: overview.tableId,
          tableName,
          listNames,
        })
        if (visuals.blocksCreated.length > 0) {
          result.partial.push(`仪表盘新增图表：${visuals.blocksCreated.join('、')}`)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.partial.push(`日历视图/仪表盘未就绪：${message}`)
    }
    if (overview.created === true) {
      result.partial.push('已新建系列总览表；日历视图与仪表盘需在授权后由下一次发布自动补齐。')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result.partial.push(`系列总览同步失败：${message}`)
  }

  const totalMinutes = plan.tasks.reduce((sum, task) => sum + task.minutes, 0)
  result.summary = `${plan.tasks.length} 项任务，合计 ${humanMinutes(totalMinutes)}；已排期 ${scheduled.entries.filter(entry => entry.date !== '').length} 项。`
  return result
}
