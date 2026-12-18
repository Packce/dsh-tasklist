/**
 * dsh-tasklist —— Web 端 HTTP 接口。
 *
 * 宿主通过 ctx.webServer.register 暴露只读/写回接口，供客户端页面 fetch：
 *   GET  /tasklist/api/tasks    读总览表全部任务
 *   POST /tasklist/api/status   回写单条任务状态
 *
 * 只挂在本地 Web 服务上；POST 要求 application/json，避免被普通表单跨站提交。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FeishuClient } from './feishu.js'
import { resolveCredentialConfig } from './publish.js'
import {
  DEFAULT_CHAT_ID,
  applyCheckin,
  buildReminderText,
  ensureProcTable,
  listProcrastinations,
  loadCheckinState,
  loadNotifyConfig,
  localYMD,
  saveCheckinState,
  summarizeProcrastinations,
} from './daily.js'
import { listOverviewTasks, loadOverviewState, setOverviewTaskQuadrant, setOverviewTaskStatus, createInboxTask } from './overview.js'
import { getAddedSource, getPending, listPending, markPendingPoll, pendingDebug, rememberAddedSource, removePending } from './pending.js'

const PREFIX = '/tasklist/api/'

/** 同一时间只允许一个打卡提交，避免双击并发时重复顺延。 */
let checkinInFlight = false

/** 复习会话映射文件：listId → sessionId。 */
function reviewMapPath() {
  const override = (process.env.FEISHU_TASKLIST_STATE_DIR ?? '').trim()
  if (override !== '') return join(override, 'review-sessions.json')
  const home = (process.env.DSH_HOME ?? '').trim()
  const dir = home !== '' ? join(home, 'tasklist') : join(homedir(), '.dsh', 'tasklist')
  return join(dir, 'review-sessions.json')
}

async function loadReviewMap() {
  try {
    const parsed = JSON.parse(await readFile(reviewMapPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function saveReviewMap(map) {
  const path = reviewMapPath()
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
}

/** 复习设置（全局一份）：{ provider, model }。 */
function reviewSettingsPath() {
  const override = (process.env.FEISHU_TASKLIST_STATE_DIR ?? '').trim()
  if (override !== '') return join(override, 'review-settings.json')
  const home = (process.env.DSH_HOME ?? '').trim()
  const dir = home !== '' ? join(home, 'tasklist') : join(homedir(), '.dsh', 'tasklist')
  return join(dir, 'review-settings.json')
}

async function loadReviewSettings() {
  try {
    const parsed = JSON.parse(await readFile(reviewSettingsPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function saveReviewSettings(settings) {
  const path = reviewSettingsPath()
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
}

/** 写一个 JSON 响应。 */
function writeJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

/** 读取 JSON 请求体（带体积上限）。 */
function readJsonBody(req, limit = 65_536) {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks = []
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** 把一条任务拼成复习提示词。 */
export function buildReviewPrompt(task) {
  const lines = []
  lines.push(`我要复习「${task.list}」里的 ${task.code}：${task.title}。`)
  if (task.contentRange !== '' && task.contentRange !== undefined) {
    lines.push('', `【内容范围】${task.contentRange}`)
  }
  if (task.knowledge !== '') {
    lines.push('', '【知识点】')
    for (const item of task.knowledge.split('；').filter(Boolean)) lines.push(`- ${item}`)
  }
  if (task.selfTest !== '') {
    lines.push('', '【自测题】')
    for (const item of task.selfTest.split('；').filter(Boolean)) lines.push(`- ${item}`)
  }
  if (task.goal !== '') lines.push('', `【完成标志】${task.goal}`)
  lines.push(
    '',
    '请按这个节奏带我复习：',
    '1. 先用两三句话帮我回忆这一节的核心结论；',
    '2. 然后出一道自测题让我作答，先不要给答案；',
    '3. 我答完后指出我漏掉或者说错的地方，并追问一个「为什么」；',
    '4. 最后用一句话总结这次复习最该记住的东西。',
    '不要一次性把所有答案列出来。',
  )
  return lines.join('\n')
}

/** 构造一条最小可用的用户消息（不依赖 @deepseek-ai/dsh-llm）。 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** 复习会话的固定标题模板：复习 · {清单名}。 */
export function reviewSessionTitle(listName) {
  return `复习 · ${String(listName ?? '').trim()}`
}

/** 取 sessionTitle 服务；老版本或测试环境可能没有。 */
function sessionTitleService(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined
  } catch {
    return undefined
  }
}

/**
 * 把复习会话命名为固定模板。
 * 会话标题若已被用户手动改过（source=user），不覆盖。
 */
function applyReviewSessionTitle(ctx, session, listName) {
  const title = reviewSessionTitle(listName)
  if (title === '复习 ·') return false
  const service = sessionTitleService(ctx)
  if (service === undefined || typeof service.rename !== 'function') return false
  try {
    if (typeof service.get === 'function') {
      const current = service.get(session)
      if (current?.source?.kind === 'user') return false
    }
    service.rename(session, title)
    return true
  } catch {
    // 改名失败不影响复习消息投递
    return false
  }
}

/**
 * 向指定会话投递一条用户消息；会话未打开时先恢复。
 * listName 非空时顺带把会话标题命名为「复习 · 清单名」。
 * @returns 是否投递成功
 */
async function deliverToSession(ctx, sessionId, text, selection, listName = '') {
  if (ctx === undefined || typeof ctx.get !== 'function') throw new Error('宿主上下文不可用')
  const agents = ctx.agents
  if (agents === undefined) throw new Error('agents 服务不可用')
  let agent = agents.get(sessionId)
  if (agent === undefined) {
    if (typeof agents.resume !== 'function') throw new Error('会话未打开且无法恢复')
    const handle = await agents.resume({ resumeSessionId: sessionId })
    agent = handle?.agent ?? undefined
  }
  if (agent === undefined) throw new Error('无法获得该会话的 agent')
  if (listName !== '') applyReviewSessionTitle(ctx, agent.session, listName)
  // 选定的复习模型：在投递前切到该会话的下一步模型选择
  if (selection !== undefined && selection !== null
    && typeof selection.provider === 'string' && typeof selection.model === 'string'
    && typeof agent.model?.select === 'function') {
    try {
      agent.model.select({ provider: selection.provider, model: selection.model })
    } catch {
      // 模型切换失败不阻断投递
    }
  }
  agent.followup(userMessage(text))
  try {
    await ctx.sessions?.flush?.(agent.session)
  } catch {
    // flush 失败不影响已入队的消息
  }
  return true
}

/** 把 review-sessions.json 中已记录的复习会话统一改成固定模板标题。 */
async function renameReviewSessions(ctx) {
  if (ctx === undefined || typeof ctx.get !== 'function') throw new Error('宿主上下文不可用')
  const agents = ctx.agents
  if (agents === undefined) throw new Error('agents 服务不可用')
  if (sessionTitleService(ctx) === undefined) throw new Error('sessionTitle 服务不可用')
  const map = await loadReviewMap()
  const renamed = []
  const skipped = []
  const failed = []
  for (const [listName, sessionId] of Object.entries(map)) {
    if (typeof sessionId !== 'string' || sessionId === '') continue
    let agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    let handle
    let resumed = false
    if (agent === undefined) {
      try {
        handle = await agents.resume({ resumeSessionId: sessionId })
        agent = handle?.agent
        resumed = true
      } catch (error) {
        failed.push(`${listName}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
    }
    if (agent === undefined) {
      failed.push(`${listName}: 无法恢复会话`)
      continue
    }
    if (applyReviewSessionTitle(ctx, agent.session, listName)) {
      try {
        await ctx.sessions?.flush?.(agent.session)
      } catch {
        // 标题事件已写入内存会话，flush 失败不阻断
      }
      renamed.push(listName)
    } else {
      skipped.push(listName)
    }
    if (resumed && typeof handle?.dispose === 'function') {
      try {
        await handle.dispose()
      } catch {
        // 释放临时恢复的 agent 失败不影响标题
      }
    }
  }
  return { renamed, skipped, failed }
}

async function withOverview(hostCtx, operation) {
  const config = await resolveCredentialConfig(hostCtx?.get?.('credentials'))
  if (config.appId === '' || config.appSecret === '') {
    throw new Error('飞书凭据未配置：请在「任务清单」面板 → 设置里填写 App ID 与 App Secret')
  }
  const state = await loadOverviewState()
  if (state === null) {
    throw new Error('系列总览尚未创建，请先在 DSH 里发布一次任务清单')
  }
  const client = new FeishuClient({
    appId: config.appId,
    appSecret: config.appSecret,
    baseUrl: config.baseUrl,
    webBase: config.webBase,
  })
  return operation(client, state, config)
}

/**
 * 造一个 `/tasklist/api` 前缀处理器。
 * @param hostCtx - 宿主上下文（用其 agents / sessions / logger）
 */
export function createApiHandler(hostCtx) {
  const logger = hostCtx?.logger
  return async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    const method = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : ''
    try {
      if (method === 'tasks') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: '仅支持 GET' })
          return
        }
        const tasks = await withOverview(hostCtx, (client, state) =>
          listOverviewTasks(client, state.appToken, state.tableId))
        const checkinState = await loadCheckinState()
        const checkinDoneToday = checkinState !== null && checkinState.date === localYMD()
        writeJson(res, 200, { ok: true, tasks, checkinDoneToday })
        return
      }

      if (method === 'status') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const recordId = typeof body.recordId === 'string' ? body.recordId : ''
        const status = typeof body.status === 'string' ? body.status : ''
        if (recordId === '') {
          writeJson(res, 400, { ok: false, error: '缺少 recordId' })
          return
        }
        const result = await withOverview(hostCtx, (client, state) =>
          setOverviewTaskStatus(client, state.appToken, state.tableId, recordId, status))
        writeJson(res, 200, { ok: true, recordId, status, ...result })
        return
      }

      if (method === 'quadrant') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const recordId = typeof body.recordId === 'string' ? body.recordId : ''
        const quadrant = typeof body.quadrant === 'string' ? body.quadrant : ''
        if (recordId === '') {
          writeJson(res, 400, { ok: false, error: '缺少 recordId' })
          return
        }
        if (quadrant === '') {
          writeJson(res, 400, { ok: false, error: '缺少 quadrant' })
          return
        }
        await withOverview(hostCtx, (client, state) =>
          setOverviewTaskQuadrant(client, state.appToken, state.tableId, recordId, quadrant))
        writeJson(res, 200, { ok: true, recordId, quadrant })
        return
      }

      if (method === 'quick-add') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const result = await withOverview(hostCtx, (client, state) =>
          createInboxTask(client, state.appToken, state.tableId, {
            title: body.title,
            date: body.date,
            start: body.start,
            end: body.end,
            priority: body.priority,
            quadrant: body.quadrant,
            minutes: body.minutes,
            note: body.note,
            contentRange: body.contentRange,
          }))
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'pending') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: '仅支持 GET' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (sessionId === '') {
          writeJson(res, 400, { ok: false, error: '缺少 sessionId' })
          return
        }
        const items = listPending(sessionId)
        markPendingPoll(sessionId, items.length)
        writeJson(res, 200, { ok: true, items })
        return
      }

      if (method === 'pending-debug') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: '仅支持 GET' })
          return
        }
        writeJson(res, 200, {
          ok: true,
          hasOn: typeof hostCtx?.on === 'function',
          debug: pendingDebug(),
        })
        return
      }

      if (method === 'from-conversation') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const entryId = typeof body.entryId === 'string' ? body.entryId : ''
        const entryType = body.entryType === 'approval' ? 'approval' : (body.entryType === 'question' ? 'question' : '')
        if (sessionId === '' || entryId === '' || entryType === '') {
          writeJson(res, 400, { ok: false, error: '缺少 sessionId / entryId / entryType' })
          return
        }
        const previous = getAddedSource(sessionId, entryType, entryId)
        if (previous !== null) {
          writeJson(res, 200, { ok: true, ...previous, existing: true })
          return
        }
        const pending = getPending(sessionId, entryType, entryId)
        const title = typeof pending?.title === 'string' && pending.title !== ''
          ? pending.title
          : (typeof body.title === 'string' ? body.title : '')
        const description = typeof pending?.description === 'string'
          ? pending.description
          : (typeof body.description === 'string' ? body.description : '')
        if (title === '') {
          writeJson(res, 404, { ok: false, error: '该待确认事项已失效，请刷新后重试' })
          return
        }
        const result = await withOverview(hostCtx, (client, state) =>
          createInboxTask(client, state.appToken, state.tableId, {
            title,
            description,
            note: description,
            date: localYMD(),
            priority: '必做',
            quadrant: typeof body.quadrant === 'string' ? body.quadrant : '',
          }))
        rememberAddedSource(sessionId, entryType, entryId, { code: result.code, quadrant: result.quadrant })
        removePending(sessionId, entryType, entryId)
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'review') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const recordId = typeof body.recordId === 'string' ? body.recordId : ''
        const offered = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (recordId === '') {
          writeJson(res, 400, { ok: false, error: '缺少 recordId' })
          return
        }
        const result = await withOverview(hostCtx, async (client, state) => {
          const tasks = await listOverviewTasks(client, state.appToken, state.tableId)
          const task = tasks.find(item => item.recordId === recordId)
          if (task === undefined) throw new Error('找不到该任务')
          const listId = `${task.list}`
          const map = await loadReviewMap()
          // 已有该清单的会话就复用；否则用客户端新建的会话并记下
          let sessionId = typeof map[listId] === 'string' ? map[listId] : ''
          if (sessionId === '' && offered !== '') {
            sessionId = offered
            map[listId] = offered
            await saveReviewMap(map)
          }
          if (sessionId === '') {
            throw new Error('没有可用的复习会话（客户端未能创建会话）')
          }
          const reused = sessionId !== offered
          const prompt = buildReviewPrompt(task)
          const settings = await loadReviewSettings()
          const selection = typeof settings.provider === 'string' && typeof settings.model === 'string'
            ? { provider: settings.provider, model: settings.model }
            : undefined
          await deliverToSession(hostCtx, sessionId, prompt, selection, task.list)
          return { sessionId, list: task.list, code: task.code, reused, promptLength: prompt.length }
        })
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'review-titles') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const result = await renameReviewSessions(hostCtx)
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'models') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: '仅支持 GET' })
          return
        }
        const llm = hostCtx?.llm
        if (llm === undefined) throw new Error('llm 服务不可用')
        const providers = llm.listProviders()
        const models = []
        for (const provider of providers) {
          try {
            const list = await llm.listModels(provider.id)
            for (const model of list) {
              models.push({ provider: provider.id, providerName: provider.name, id: model.id, name: model.name ?? model.id })
            }
          } catch {
            // 某个 provider 拉不到模型不影响其他
          }
        }
        const settings = await loadReviewSettings()
        const selected = typeof settings.provider === 'string' && typeof settings.model === 'string'
          ? { provider: settings.provider, model: settings.model }
          : null
        writeJson(res, 200, {
          ok: true,
          providers: providers.map(provider => ({ id: provider.id, name: provider.name })),
          models,
          selected,
        })
        return
      }

      if (method === 'model') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) {
          writeJson(res, 415, { ok: false, error: '需要 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const provider = typeof body.provider === 'string' ? body.provider : ''
        const model = typeof body.model === 'string' ? body.model : ''
        if (provider === '' || model === '') {
          writeJson(res, 400, { ok: false, error: '缺少 provider / model' })
          return
        }
        await saveReviewSettings({ ...(await loadReviewSettings()), provider, model })
        writeJson(res, 200, { ok: true, provider, model })
        return
      }

      if (method === 'credentials') {
        const creds = hostCtx?.get?.('credentials') ?? hostCtx?.credentials
        if (creds === undefined) throw new Error('凭据服务不可用')
        const REFS = [
          ['appId', 'FEISHU_APP_ID'],
          ['appSecret', 'FEISHU_APP_SECRET'],
          ['folderToken', 'FEISHU_FOLDER_TOKEN'],
          ['webBase', 'FEISHU_WEB_BASE'],
        ]
        if (req.method === 'GET') {
          const info = {}
          for (const [field, ref] of REFS) {
            try {
              const described = await creds.describe(ref)
              info[field] = { configured: described?.configured === true, masked: described?.masked ?? '' }
            } catch {
              info[field] = { configured: false, masked: '' }
            }
          }
          writeJson(res, 200, { ok: true, info })
          return
        }
        if (req.method === 'POST') {
          const contentType = String(req.headers['content-type'] ?? '')
          if (!contentType.includes('application/json')) {
            writeJson(res, 415, { ok: false, error: '需要 application/json' })
            return
          }
          const body = await readJsonBody(req)
          for (const [field, ref] of REFS) {
            const value = typeof body[field] === 'string' ? body[field].trim() : ''
            if (value !== '') await creds.set(ref, value)
          }
          writeJson(res, 200, { ok: true })
          return
        }
        writeJson(res, 405, { ok: false, error: '仅支持 GET / POST' })
        return
      }

      if (method === 'notify') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        const result = await withOverview(hostCtx, async (client, state) => {
          const tasks = await listOverviewTasks(client, state.appToken, state.tableId)
          const notify = await loadNotifyConfig()
          const chatId = notify.chatId || DEFAULT_CHAT_ID
          if (chatId === '') throw new Error('未配置提醒群 Chat ID：请在「任务清单」面板 → 设置里填写')
          const text = buildReminderText(tasks, localYMD())
          await client.sendChatText(chatId, text)
          return { chatId, text }
        })
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'checkin') {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: '仅支持 POST' })
          return
        }
        if (checkinInFlight) {
          writeJson(res, 409, { ok: false, error: '正在提交打卡，请稍候。' })
          return
        }
        checkinInFlight = true
        try {
          const today = localYMD()
          const previous = await loadCheckinState()
          if (previous !== null && previous.date === today) {
            writeJson(res, 409, { ok: false, error: '今日已提交过打卡，不能重复提交。' })
            return
          }
          const body = await readJsonBody(req)
          const items = Array.isArray(body.items) ? body.items : []
          const strategy = body.strategy === 'postpone' ? 'postpone' : 'nextday'
          const tomorrowSlots = Array.isArray(body.tomorrowSlots) ? body.tomorrowSlots : []
          const result = await withOverview(hostCtx, async (client, state, config) => {
            const tasks = await listOverviewTasks(client, state.appToken, state.tableId)
            const procState = await ensureProcTable(client, config.folderToken)
            return applyCheckin(client, {
              tasks,
              items,
              strategy,
              tomorrowSlots,
              overview: { appToken: state.appToken, tableId: state.tableId },
              procState,
            })
          })
          try {
            await saveCheckinState({ date: today, strategy, submittedAt: new Date().toISOString() })
          } catch (error) {
            hostCtx?.logger?.warn?.(`checkin state save failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          writeJson(res, 200, { ok: true, ...result })
          return
        } finally {
          checkinInFlight = false
        }
      }

      if (method === 'stats') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: '仅支持 GET' })
          return
        }
        const result = await withOverview(hostCtx, async (client, state, config) => {
          const procState = await ensureProcTable(client, config.folderToken)
          const items = await listProcrastinations(client, procState)
          return { stats: summarizeProcrastinations(items), url: procState.url ?? '' }
        })
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'notify-config') {
        if (req.method === 'GET') {
          const cfg = await loadNotifyConfig()
          writeJson(res, 200, { ok: true, time: cfg.time, chatId: cfg.chatId })
          return
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          const current = await loadReviewSettings()
          const next = { ...current }
          if (typeof body.time === 'string' && /^\d{1,2}:\d{2}$/u.test(body.time)) {
            const [h, m] = body.time.split(':')
            next.notifyTime = `${h.padStart(2, '0')}:${m}`
          }
          if (typeof body.chatId === 'string') next.chatId = body.chatId.trim()
          await saveReviewSettings(next)
          writeJson(res, 200, { ok: true })
          return
        }
        writeJson(res, 405, { ok: false, error: '仅支持 GET / POST' })
        return
      }

      writeJson(res, 404, { ok: false, error: `未知接口：${method}` })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger?.warn?.(`tasklist api ${method || '(root)'} failed: ${message}`)
      writeJson(res, 500, { ok: false, error: message })
    }
  }
}
