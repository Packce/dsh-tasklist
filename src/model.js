/**
 * dsh-tasklist —— 任务清单数据模型。
 *
 * 纯函数、零依赖：负责把模型给出的结构化清单归一化、校验，
 * 并把问题整理成 warnings 交回模型自我修正。
 */

/** 清单类型。 */
export const KIND_VALUES = ['学习', '工作']

/** 拆解粒度。 */
export const GRANULARITY_VALUES = ['粗', '中', '细']

/** 优先级。 */
export const PRIORITY_VALUES = ['must', 'optional']

/** 每周时段可用的星期名。 */
export const DAY_VALUES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** 粒度对应的单任务时长区间（分钟）。 */
export const GRANULARITY_RANGE = {
  粗: [60, 120],
  中: [30, 60],
  细: [15, 30],
}

/** 达到该任务数即视为「大型清单」：未明确选择是否加入四象限时要求模型先问用户。 */
export const LARGE_LIST_TASK_THRESHOLD = 15

const DAY_INDEX = { 周日: 0, 周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6 }

/** 单任务参数 schema（原始 JSON Schema 子集）。 */
const TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '任务编号，如 T1；本次清单内唯一。' },
    title: { type: 'string', description: '任务名称，动词开头的一句话。' },
    contentRange: { type: 'string', description: '内容范围：对应书/资料/视频的具体部分，如 P102-106、第3章、视频P21；没有明确部分时留空。' },
    minutes: { type: 'integer', description: '预计耗时（分钟）。' },
    priority: { type: 'string', enum: [...PRIORITY_VALUES], description: 'must=必做，optional=可选。' },
    dependsOn: { type: 'array', items: { type: 'string' }, description: '前置任务的编号列表。' },
    goal: { type: 'string', description: '完成标志：做到什么程度算完成。' },
    steps: { type: 'array', items: { type: 'string' }, description: '具体执行步骤。' },
    knowledge: { type: 'array', items: { type: 'string' }, description: '学习类：本任务覆盖的知识点。' },
    selfTest: { type: 'array', items: { type: 'string' }, description: '学习类：自测题。' },
    review: { type: 'array', items: { type: 'string' }, description: '学习类：复习节点。' },
    deliverable: { type: 'string', description: '工作类：交付物。' },
    acceptance: { type: 'array', items: { type: 'string' }, description: '工作类：验收标准。' },
    risks: { type: 'array', items: { type: 'string' }, description: '工作类：风险点。' },
  },
  required: ['id', 'title', 'minutes', 'priority'],
}

/** 清单参数 schema。 */
export const PLAN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: '清单标题，如「《线性代数》第三章 学习清单」。' },
    kind: { type: 'string', enum: [...KIND_VALUES], description: '学习 或 工作。' },
    granularity: {
      type: 'string',
      enum: [...GRANULARITY_VALUES],
      description: '拆解粒度：粗=60~120 分钟/任务，中=30~60，细=15~30。缺省按中。',
    },
    source: { type: 'string', description: '资料来源摘要：文件、链接或粘贴内容的来源说明。' },
    startDate: { type: 'string', description: '排期起始日期，YYYY-MM-DD；缺省为今天。' },
    weeks: { type: 'integer', description: '排期覆盖周数，默认 8，最大 26。' },
    weeklySlots: {
      type: 'array',
      description: '用户提供的具体可用时段；一条 = 某星期的某个时间段。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          day: { type: 'string', enum: [...DAY_VALUES] },
          start: { type: 'string', description: 'HH:MM。' },
          end: { type: 'string', description: 'HH:MM。' },
        },
        required: ['day', 'start', 'end'],
      },
    },
    includeInQuadrant: {
      type: 'boolean',
      description: '是否把本次清单的任务加入四象限。整本书/整门课/整套视频等大型清单，必须先询问用户后如实传 true 或 false；小型清单可省略（默认 true）。',
    },
    tasks: {
      type: 'array',
      description: '任务列表，按执行顺序给出。',
      items: TASK_SCHEMA,
    },
  },
  required: ['title', 'kind', 'tasks'],
}

/** 把 "HH:MM" 解析为当日分钟数；非法返回 null。 */
export function parseHHMM(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

/** 把当日分钟数格式化为 "HH:MM"。 */
export function formatHHMM(minutes) {
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** 把 "YYYY-MM-DD" 解析为 UTC 正午 Date；非法返回 null。 */
export function parseYMD(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return date
}

/** Date → "YYYY-MM-DD"。 */
export function formatYMD(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/** 在 YMD 字符串上加天数。 */
export function addDays(ymd, days) {
  const date = parseYMD(ymd)
  if (date === null) return ymd
  date.setUTCDate(date.getUTCDate() + days)
  return formatYMD(date)
}

/** YMD 的星期索引（周日=0）。 */
export function weekdayIndexOfYMD(ymd) {
  const date = parseYMD(ymd)
  return date === null ? 0 : date.getUTCDay()
}

/** 星期的中文名（周日=0）。 */
export const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/**
 * 归一化并校验模型给出的清单。
 * @param raw - 模型传入的参数对象。
 * @returns { plan, warnings } — plan 是可直接渲染/发布的规范结构。
 * @throws {Error} 结构性错误（无法靠警告修复的那类）。
 */
export function normalizePlan(raw) {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('清单数据必须是对象。')
  }
  const warnings = []

  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (title === '') throw new Error('清单缺少 title（清单标题）。')

  const kind = raw.kind
  if (!KIND_VALUES.includes(kind)) {
    throw new Error(`清单 kind 必须是 ${KIND_VALUES.join(' 或 ')}，收到：${String(kind)}`)
  }

  let granularity = raw.granularity
  if (granularity === undefined) {
    granularity = '中'
    warnings.push('未指定 granularity，已按「中」（30~60 分钟/任务）处理。')
  } else if (!GRANULARITY_VALUES.includes(granularity)) {
    throw new Error(`granularity 必须是 ${GRANULARITY_VALUES.join(' / ')}，收到：${String(granularity)}`)
  }

  const [minMinutes, maxMinutes] = GRANULARITY_RANGE[granularity]

  const startDateRaw = raw.startDate
  let startDate
  if (startDateRaw === undefined) {
    const today = new Date()
    startDate = formatYMD(new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())))
  } else {
    const parsed = parseYMD(startDateRaw)
    if (parsed === null) throw new Error(`startDate 必须是 YYYY-MM-DD，收到：${String(startDateRaw)}`)
    startDate = formatYMD(parsed)
  }

  let weeks = 8
  if (raw.weeks !== undefined) {
    const value = Number(raw.weeks)
    if (!Number.isInteger(value) || value < 1 || value > 26) {
      throw new Error(`weeks 必须是 1~26 的整数，收到：${String(raw.weeks)}`)
    }
    weeks = value
  }

  const weeklySlots = []
  if (raw.weeklySlots !== undefined) {
    if (!Array.isArray(raw.weeklySlots)) throw new Error('weeklySlots 必须是数组。')
    for (const [index, slot] of raw.weeklySlots.entries()) {
      if (slot === null || typeof slot !== 'object') throw new Error(`weeklySlots[${index}] 必须是对象。`)
      const dayIndex = DAY_INDEX[slot.day]
      if (dayIndex === undefined) {
        throw new Error(`weeklySlots[${index}].day 必须是 ${DAY_VALUES.join(' / ')}，收到：${String(slot.day)}`)
      }
      const startMin = parseHHMM(slot.start)
      const endMin = parseHHMM(slot.end)
      if (startMin === null || endMin === null) {
        throw new Error(`weeklySlots[${index}] 的 start/end 必须是 HH:MM。`)
      }
      if (endMin <= startMin) {
        throw new Error(`weeklySlots[${index}] 的结束时间必须晚于开始时间。`)
      }
      weeklySlots.push({ day: slot.day, dayIndex, start: slot.start, end: slot.end, startMin, endMin })
    }
  } else {
    warnings.push('未提供 weeklySlots，本次只做顺序拆解，不做具体日期排期。')
  }

  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    throw new Error('tasks 必须是非空数组。')
  }

  const seen = new Set()
  const tasks = []
  for (const [index, task] of raw.tasks.entries()) {
    if (task === null || typeof task !== 'object') throw new Error(`tasks[${index}] 必须是对象。`)

    const id = typeof task.id === 'string' && task.id.trim() !== '' ? task.id.trim() : `T${index + 1}`
    if (seen.has(id)) throw new Error(`任务编号重复：${id}`)
    seen.add(id)

    const taskTitle = typeof task.title === 'string' ? task.title.trim() : ''
    if (taskTitle === '') throw new Error(`任务 ${id} 缺少 title。`)

    const minutes = Number(task.minutes)
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`任务 ${id} 的 minutes 必须是正数。`)

    const priority = task.priority
    if (!PRIORITY_VALUES.includes(priority)) {
      throw new Error(`任务 ${id} 的 priority 必须是 ${PRIORITY_VALUES.join(' / ')}。`)
    }

    const dependsOn = Array.isArray(task.dependsOn) ? task.dependsOn.map(String) : []

    if (minutes < minMinutes - 5 || minutes > maxMinutes + 5) {
      warnings.push(`任务 ${id} 耗时 ${minutes} 分钟，超出「${granularity}」粒度区间 ${minMinutes}~${maxMinutes}。`)
    }

    tasks.push({
      id,
      title: taskTitle,
      minutes: Math.round(minutes),
      priority,
      dependsOn,
      goal: typeof task.goal === 'string' ? task.goal.trim() : '',
      contentRange: typeof task.contentRange === 'string' ? task.contentRange.trim() : '',
      steps: stringList(task.steps),
      knowledge: stringList(task.knowledge),
      selfTest: stringList(task.selfTest),
      review: stringList(task.review),
      deliverable: typeof task.deliverable === 'string' ? task.deliverable.trim() : '',
      acceptance: stringList(task.acceptance),
      risks: stringList(task.risks),
      index,
    })
  }

  // 依赖必须指向存在的任务，且不能自指。
  for (const task of tasks) {
    const kept = []
    for (const dependency of task.dependsOn) {
      if (dependency === task.id) {
        warnings.push(`任务 ${task.id} 依赖了自己，已忽略该依赖。`)
        continue
      }
      if (!seen.has(dependency)) {
        warnings.push(`任务 ${task.id} 依赖了不存在的任务 ${dependency}，已忽略该依赖。`)
        continue
      }
      kept.push(dependency)
    }
    task.dependsOn = kept
  }

  if (!tasks.some(task => task.priority === 'must')) {
    warnings.push('清单中没有任何 must（必做）任务，建议至少保留一项必做。')
  }

  const cycle = findCycle(tasks)
  if (cycle !== null) {
    warnings.push(`任务依赖构成环（${cycle.join(' → ')}），排期时已按原顺序处理。`)
  }

  const totalMinutes = tasks.reduce((sum, task) => sum + task.minutes, 0)

  let includeInQuadrant = true
  if (raw.includeInQuadrant !== undefined) {
    if (typeof raw.includeInQuadrant !== 'boolean') {
      throw new Error(`includeInQuadrant 必须是布尔值 true 或 false，收到：${String(raw.includeInQuadrant)}`)
    }
    includeInQuadrant = raw.includeInQuadrant
  } else if (tasks.length >= LARGE_LIST_TASK_THRESHOLD) {
    throw new Error(
      `本清单共 ${tasks.length} 项任务，属于大型清单。请先询问用户是否加入四象限，`
      + '然后用 includeInQuadrant: true 或 false 重新调用。',
    )
  }

  return {
    plan: {
      title,
      kind,
      granularity,
      source: typeof raw.source === 'string' ? raw.source.trim() : '',
      startDate,
      weeks,
      weeklySlots,
      includeInQuadrant,
      tasks,
    },
    warnings,
  }
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter(item => typeof item === 'string' && item.trim() !== '')
    .map(item => item.trim())
}

/** 检测依赖环；无环返回 null。 */
function findCycle(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const state = new Map() // 0=未访问 1=在栈 2=完成
  const stack = []

  const visit = (id) => {
    const current = state.get(id) ?? 0
    if (current === 2) return null
    if (current === 1) {
      const from = stack.indexOf(id)
      return [...stack.slice(from === -1 ? 0 : from), id]
    }
    state.set(id, 1)
    stack.push(id)
    const task = byId.get(id)
    for (const dependency of task?.dependsOn ?? []) {
      const found = visit(dependency)
      if (found !== null) return found
    }
    stack.pop()
    state.set(id, 2)
    return null
  }

  for (const task of tasks) {
    const found = visit(task.id)
    if (found !== null) return found
  }
  return null
}
