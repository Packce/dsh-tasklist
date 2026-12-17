/**
 * dsh-tasklist —— 把学习 / 工作资料拆解成可执行任务清单，并落到飞书云文档 + 多维表格。
 *
 * 设计约定：
 *  - 拆解由当前会话的模型完成；本插件只负责校验结构、渲染、排期与写入。
 *  - 两个工具分两阶段：tasklist_preview 只出预览（不联网），tasklist_publish 才写入飞书。
 *  - 凭据优先从 DSH 凭据服务读取（「任务清单」面板 → 设置写入），缺省回退环境变量
 *    FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_FOLDER_TOKEN；插件自己的文件不落盘密钥。
 *  - 零第三方依赖：不 import 任何 @deepseek-ai/* 包，直接注册原始工具与指令定义。
 */

import { randomUUID } from 'node:crypto'
import { GRANULARITY_VALUES, KIND_VALUES, PLAN_PARAMETERS, normalizePlan } from './src/model.js'
import { scheduleTasks } from './src/schedule.js'
import { renderDocument, renderPreview } from './src/render.js'
import { publishPlan, readConfigFromEnv, resolveCredentialConfig } from './src/publish.js'
import { createApiHandler } from './src/api.js'
import { FeishuClient } from './src/feishu.js'
import { listOverviewTasks, loadOverviewState } from './src/overview.js'
import { buildReminderText, loadNotifyConfig, localHHMM, localYMD } from './src/daily.js'
import { dropPending, markPendingListeners, nextPendingId, recordPending } from './src/pending.js'

export const name = 'dsh-tasklist'
// agents / sessions / llm 供 /tasklist/api 下的复习投递与模型列表使用
export const inject = ['tools', 'agents', 'sessions', 'llm']

const PREVIEW_TOOL = 'tasklist_preview'
const PUBLISH_TOOL = 'tasklist_publish'
const COMMAND_NAME = 'tasklist'

const TOOL_PREFIX = '把资料拆成任务清单'

const PREVIEW_DESCRIPTION = [
  '阶段一：校验并预览任务清单（不联网）。',
  '当用户要求把某份学习资料或工作任务拆成清单时，先用本工具生成预览，',
  '把预览展示给用户确认；用户确认后再调用 tasklist_publish 写入飞书。',
  '你必须自己完成拆解：逐条给出任务的编号、标题、预计耗时、优先级与依赖。',
  '每项任务尽量给出 contentRange（内容范围）：对应书/资料/视频的具体部分，如 P102-106、第3章、视频P21，直接写用户能定位到的那一段；没有明确部分时留空。',
  '粒度未由用户说明时，不要猜：先问清楚是粗(60~120分钟)、中(30~60分钟)、细(15~30分钟)。',
  '如果任务数预计达到 15 项，或资料是整本书、整门课、整套视频等大型清单，必须先问用户是否加入四象限，并用 includeInQuadrant 传入 true/false；不要自行假设。',
  '学习类任务请补充 knowledge(知识点)、selfTest(自测题)、review(复习节点)；',
  '工作类任务请补充 deliverable(交付物)、acceptance(验收标准)、risks(风险点)。',
].join('')

const PUBLISH_DESCRIPTION = [
  '阶段二：把已确认的清单写入飞书云文档与多维表格。',
  '仅当用户已经确认过预览内容后再调用。',
  '写入前会先落地一份本地 Markdown 草稿，因此即使飞书失败也不会丢失内容。',
  '参数与 tasklist_preview 完全一致，直接传同一份清单即可。',
].join('')

/** 预览工具的产出 schema。 */
const PREVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
    taskCount: { type: 'integer' },
    totalMinutes: { type: 'integer' },
    mustCount: { type: 'integer' },
    scheduledCount: { type: 'integer' },
  },
  required: ['markdown', 'warnings', 'taskCount', 'totalMinutes', 'mustCount', 'scheduledCount'],
}

/** 发布工具的产出 schema。 */
const PUBLISH_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    draftPath: { type: 'string' },
    documentUrl: { type: 'string' },
    bitableUrl: { type: 'string' },
    overviewUrl: { type: 'string' },
    recordCount: { type: 'integer' },
    blockCount: { type: 'integer' },
    summary: { type: 'string' },
    partial: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['draftPath', 'documentUrl', 'bitableUrl', 'overviewUrl', 'recordCount', 'blockCount', 'summary', 'partial', 'warnings'],
}

/**
 * 插件主体。
 * @param ctx - Cordis 上下文。
 */
export function apply(ctx) {
  // ---------- 系统提示：把协作约定讲给模型 ----------
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'tasklist',
      order: 2410,
      text: [
        '## 任务清单（飞书）',
        `用户要求把资料或任务拆成清单时，你自己负责拆解，用 ${PREVIEW_TOOL} 生成预览，`
        + `用 ${PUBLISH_TOOL} 写入飞书。规则：`,
        `1. 粒度未说明就先问：粗(60~120 分钟/任务)、中(30~60)、细(15~30)。不要默认。`,
        `2. 先 ${PREVIEW_TOOL} 出预览并展示给用户，得到确认后才 ${PUBLISH_TOOL}。`,
        '3. 每个任务必须给编号、标题、预计耗时、优先级(must/optional)与 dependsOn；并尽量给出 contentRange（内容范围，如 P102-106、第3章、视频P21）。',
        '4. 如果任务数预计达到 15 项，或资料是整本书、整门课、整套视频等大型清单，必须先问用户是否加入四象限，并把回答传入 includeInQuadrant（true/false）；不要自行假设。',
        '5. 学习类补 knowledge/selfTest/review；工作类补 deliverable/acceptance/risks。',
        '6. 排期只用用户给出的具体时段（weeklySlots），不要自行平均分配。',
        '7. 写入失败时如实报告错误，并告知本地 Markdown 草稿路径。',
      ].join('\n'),
    })
  })

  // ---------- 工具：预览 ----------
  ctx.tools.register({
    name: PREVIEW_TOOL,
    description: PREVIEW_DESCRIPTION,
    parameters: PLAN_PARAMETERS,
    output: {
      schema: PREVIEW_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    presentCall: () => ({ card: 'generic', title: `${TOOL_PREFIX}（预览）`, kind: 'other' }),
    execute: async (args) => {
      const { plan, warnings } = normalizePlan(args)
      const scheduled = scheduleTasks(plan)
      const markdown = renderPreview(plan, scheduled, warnings)
      const totalMinutes = plan.tasks.reduce((sum, task) => sum + task.minutes, 0)
      return {
        markdown,
        warnings,
        taskCount: plan.tasks.length,
        totalMinutes,
        mustCount: plan.tasks.filter(task => task.priority === 'must').length,
        scheduledCount: scheduled.entries.filter(entry => entry.date !== '').length,
      }
    },
  })

  // ---------- 工具：发布 ----------
  ctx.tools.register({
    name: PUBLISH_TOOL,
    description: PUBLISH_DESCRIPTION,
    parameters: PLAN_PARAMETERS,
    timeoutMs: 180_000,
    output: {
      schema: PUBLISH_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderPublishResult(value) }],
    },
    presentCall: () => ({ card: 'generic', title: `${TOOL_PREFIX}（写入飞书）`, kind: 'other' }),
    execute: async (args, exec) => {
      const { plan, warnings } = normalizePlan(args)
      const scheduled = scheduleTasks(plan)
      const result = await publishPlan(plan, scheduled, warnings, {
        config: await resolveCredentialConfig(ctx.get('credentials')),
        signal: exec.signal,
        logger: ctx.logger,
      })
      return result
    },
  })

  // ---------- 指令：/tasklist ----------
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: COMMAND_NAME,
      description: '把学习或工作资料拆成任务清单并写入飞书',
      input: { hint: '<学习|工作> <内容或链接> [粒度: 粗|中|细] [时段: 周一至五 20:00-22:00]' },
      handler: ({ agent, rawInput }) => {
        const text = rawInput.trim()
        if (text === '') {
          return {
            kind: 'error',
            text: [
              '用法：/tasklist <学习|工作> <内容或链接> [粒度] [时段]',
              '示例：/tasklist 学习 《线性代数》第三章 中 周一至五 20:00-22:00',
              `粒度可选：${GRANULARITY_VALUES.join(' / ')}；类型可选：${KIND_VALUES.join(' / ')}。`,
            ].join('\n'),
          }
        }

        const parsed = parseCommandInput(text)
        const missing = []
        if (parsed.kind === undefined) missing.push(`类型（${KIND_VALUES.join(' / ')}）`)
        if (parsed.granularity === undefined) missing.push(`粒度（${GRANULARITY_VALUES.join(' / ')}）`)

        // 交给模型继续：它负责真正拆解，并在信息不全时向用户提问。
        const instruction = buildInstruction(parsed, missing)
        agent.steer({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: instruction }],
          source: { kind: 'user' },
        })

        const notes = []
        if (missing.length > 0) notes.push(`缺少 ${missing.join('、')}，我会先向你确认。`)
        if (parsed.granularity === undefined && !missing.some(item => item.startsWith('粒度'))) {
          notes.push('未说明粒度，我会先问你。')
        }
        return {
          kind: 'success',
          text: `已收到任务清单请求${notes.length === 0 ? '' : `（${notes.join(' ')}）`}，正在拆解…`,
        }
      },
    })
  })

  // ---------- Web 接口：供客户端页面读取任务、回写状态 ----------
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/tasklist/api',
      handler: createApiHandler(ctx),
    }), 'dsh-tasklist: /tasklist/api routes')
  })

  // ---------- 会话待确认事项：只观察，不认领请求 ----------
  const sessionIdOf = (value) => {
    const agent = value?.agent
    if (agent === undefined || agent === null) return ''
    return sessionIdOfAgent(agent)
  }
  const sessionIdOfAgent = (agent) => {
    if (agent === undefined || agent === null) return ''
    if (typeof agent.id === 'string' && agent.id !== '') return agent.id
    if (typeof agent.sessionId === 'string' && agent.sessionId !== '') return agent.sessionId
    return ''
  }
  const currentSessionId = () => {
    try {
      return sessionIdOfAgent(ctx.get('agents')?.currentInitiator?.())
    } catch {
      return ''
    }
  }
  if (typeof ctx.on === 'function') {
    // 这些事件按 agent 作用域派发；插件要跨会话观察，必须显式注册为 global。
    // prepend 确保排在真正的回答/审批方之前，否则对方不调用 next() 时我们永远收不到事件。
    ctx.on('user-questions/request', async (request, next) => {
      const questions = Array.isArray(request?.questions) ? request.questions : []
      const first = questions[0]
      const title = String(first?.question ?? first?.header ?? '回答会话提问').slice(0, 200)
      const description = questions.map(item => String(item?.question ?? '')).filter(item => item !== '').join('\n')
      const entryId = request?.wait?.callId === undefined
        ? nextPendingId('question')
        : String(request.wait.callId)
      const reference = recordPending(sessionIdOf(request) || currentSessionId(), {
        entryType: 'question',
        entryId,
        title,
        description: description === '' ? title : description,
      })
      try {
        return await next()
      } finally {
        dropPending(reference)
      }
    }, { global: true, prepend: true })

    ctx.on('approval/request', async (request, next) => {
      const display = request?.displayReason
      const reason = display !== undefined && display !== null && typeof display === 'object'
        ? (display.zh ?? display.en ?? '')
        : (request?.reason ?? '')
      const entryId = request?.callId === undefined
        ? nextPendingId('approval')
        : String(request.callId)
      const reference = recordPending(sessionIdOf(request) || currentSessionId(), {
        entryType: 'approval',
        entryId,
        title: `确认 ${String(request?.toolName ?? '工具')} 的执行`,
        description: String(reason),
      })
      try {
        return await next()
      } finally {
        dropPending(reference)
      }
    }, { global: true, prepend: true })
    markPendingListeners(true)
  }

  // 每日提醒：每 30 秒检查一次，到点后当天只发一次
  ctx.effect(() => {
    let lastSent = ''
    const tick = async () => {
      try {
        const notify = await loadNotifyConfig()
        if (notify.chatId === '') return
        const today = localYMD()
        if (lastSent === today) return
        if (localHHMM() < notify.time) return
        const state = await loadOverviewState()
        if (state === null) return
        const config = await resolveCredentialConfig(ctx.get('credentials'))
        if (config.appId === '' || config.appSecret === '') return
        const client = new FeishuClient({
          appId: config.appId,
          appSecret: config.appSecret,
          baseUrl: config.baseUrl,
          webBase: config.webBase,
        })
        const tasks = await listOverviewTasks(client, state.appToken, state.tableId)
        await client.sendChatText(notify.chatId, buildReminderText(tasks, today))
        lastSent = today
      } catch (error) {
        ctx.logger?.warn?.(`daily notify failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const timer = setInterval(() => { void tick() }, 30_000)
    // 不让定时器阻止 Node 进程退出（测试/退出时更干净）
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-tasklist: daily reminder')
}

/** 解析 /tasklist 的输入。 */
export function parseCommandInput(text) {
  const kind = KIND_VALUES.find(value => text.startsWith(value))
    ?? (/(^|\s)(学习|工作)(\s|$)/u.exec(text)?.[2])
  const granularity = GRANULARITY_VALUES.find(value => new RegExp(`(^|\\s)${value}(\\s|$)`, 'u').test(text))
    ?? (/粒度\s*[:：]?\s*(粗|中|细)/u.exec(text)?.[1])

  // 时段：形如「周一至五 20:00-22:00」「周一,周三 19:30-21:00」
  const slots = parseSlots(text)

  return {
    kind,
    granularity,
    slots,
    content: text,
  }
}

const DAY_CHAR_TO_LABEL = { 一: '周一', 二: '周二', 三: '周三', 四: '周四', 五: '周五', 六: '周六', 日: '周日', 天: '周日' }

/** 从自由文本里尽力抽出每周可用时段。 */
export function parseSlots(text) {
  const slots = []
  const pattern = /(周[一二三四五六日天])(?:\s*(?:至|到|-|~)\s*(周?[一二三四五六日天]))?\s*(\d{1,2}:\d{2})\s*[-~至到]\s*(\d{1,2}:\d{2})/gu
  let match
  while ((match = pattern.exec(text)) !== null) {
    const startDay = DAY_CHAR_TO_LABEL[match[1].slice(1)]
    const endDayChar = match[2] === undefined ? undefined : match[2].replace(/^周/u, '')
    const endDay = endDayChar === undefined ? startDay : DAY_CHAR_TO_LABEL[endDayChar]
    const days = endDayChar === undefined ? [startDay] : expandDayRange(startDay, endDay)
    for (const day of days) {
      slots.push({ day, start: match[3], end: match[4] })
    }
  }
  return slots
}

function expandDayRange(startDay, endDay) {
  const order = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  const from = order.indexOf(startDay)
  const to = order.indexOf(endDay)
  if (from === -1 || to === -1) return [startDay]
  const output = []
  let cursor = from
  for (;;) {
    output.push(order[cursor])
    if (cursor === to) break
    cursor = (cursor + 1) % 7
    if (output.length > 7) break
  }
  return output
}

/** 拼出交给模型的指令文本。 */
export function buildInstruction(parsed, missing) {
  const lines = []
  lines.push('请把下面这份资料拆解成任务清单，并写入飞书。')
  lines.push('')
  lines.push(`【原始输入】${parsed.content}`)
  if (parsed.kind !== undefined) lines.push(`【已识别类型】${parsed.kind}`)
  if (parsed.granularity !== undefined) lines.push(`【已识别粒度】${parsed.granularity}`)
  if (parsed.slots.length > 0) {
    lines.push(`【已识别时段】${parsed.slots.map(slot => `${slot.day} ${slot.start}-${slot.end}`).join('；')}`)
  }
  lines.push('')
  lines.push('执行要求：')
  lines.push(`1. 先用 ${PREVIEW_TOOL} 生成预览，把任务表展示给我确认；我确认后再用 ${PUBLISH_TOOL} 写入飞书。`)
  lines.push('2. 如果资料来自链接或文件，请先读取内容再拆解。')
  if (missing.length > 0) {
    lines.push(`3. 还缺 ${missing.join('、')}：请先向我提问补齐，不要自行假设。`)
  } else {
    lines.push('3. 如果排期所需的时间段不明确，请先问我。')
  }
  lines.push('4. 如果这是大型清单（达到 15 项，或整本书、整门课、整套视频），先问我是否加入四象限，并把我的选择传入 includeInQuadrant。')
  return lines.join('\n')
}

/** 发布结果的模型可读文本。 */
function renderPublishResult(value) {
  const lines = ['已写入飞书。']
  if (value.documentUrl !== '') lines.push(`- 云文档：${value.documentUrl}`)
  if (value.bitableUrl !== '') lines.push(`- 多维表格：${value.bitableUrl}（${value.recordCount} 条记录）`)
  if (value.overviewUrl !== '') lines.push(`- 系列总览：${value.overviewUrl}`)
  if (value.documentUrl === '' && value.bitableUrl === '') lines.push('- 飞书写入未完成，详见下方提示。')
  if (value.draftPath !== '') lines.push(`- 本地草稿：${value.draftPath}`)
  if (value.summary !== '') lines.push(`- 概览：${value.summary}`)
  for (const item of value.partial) lines.push(`- ⚠️ ${item}`)
  for (const item of value.warnings) lines.push(`- ℹ️ ${item}`)
  return lines.join('\n')
}

export { readConfigFromEnv }
