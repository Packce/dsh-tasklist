/**
 * dsh-tasklist —— 排期器。
 *
 * 依据用户给出的具体每周时段（weeklySlots），把任务按依赖与优先级铺进日历。
 * 纯函数：同一输入必然得到同一排期。
 */

import {
  DAY_VALUES,
  WEEKDAY_LABELS,
  addDays,
  formatHHMM,
  formatYMD,
  weekdayIndexOfYMD,
} from './model.js'

/**
 * 按依赖关系与优先级排出任务的执行顺序。
 * must 优先、其次按模型给出的原始顺序；依赖未满足的任务后移。
 * @param tasks - 归一化后的任务数组。
 * @returns 排好序的任务数组（含环时退化为稳定顺序）。
 */
export function orderTasks(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const state = new Map()
  const output = []

  const priorityRank = task => (task.priority === 'must' ? 0 : 1)

  const visit = (task) => {
    const current = state.get(task.id)
    if (current === 'done') return
    if (current === 'visiting') return // 环：直接跳过，靠 orderTasks 的稳定兜底
    state.set(task.id, 'visiting')
    for (const dependency of task.dependsOn) {
      const target = byId.get(dependency)
      if (target !== undefined) visit(target)
    }
    state.set(task.id, 'done')
    output.push(task)
  }

  // 先按优先级 + 原始顺序遍历，保证 must 尽早被访问。
  const seeds = [...tasks].sort((a, b) => priorityRank(a) - priorityRank(b) || a.index - b.index)
  for (const task of seeds) visit(task)

  // 环上的任务可能没被输出，按原始顺序补齐。
  const emitted = new Set(output.map(task => task.id))
  for (const task of tasks) {
    if (!emitted.has(task.id)) output.push(task)
  }
  return output
}

/**
 * 把任务铺进具体时段。
 * @param plan - 归一化后的 plan。
 * @returns { entries, unscheduled, span } — entries 每项含日期与起止时间。
 */
export function scheduleTasks(plan) {
  const ordered = orderTasks(plan.tasks)
  if (plan.weeklySlots.length === 0) {
    return {
      entries: ordered.map(task => ({
        task,
        date: '',
        weekday: '',
        start: '',
        end: '',
        minutes: task.minutes,
      })),
      unscheduled: [],
      span: { firstDate: '', lastDate: '', days: 0, totalMinutes: 0 },
    }
  }

  const windows = []
  const totalDays = plan.weeks * 7
  for (let offset = 0; offset < totalDays; offset += 1) {
    const date = addDays(plan.startDate, offset)
    const weekday = weekdayIndexOfYMD(date)
    const dayName = WEEKDAY_LABELS[weekday]
    for (const slot of plan.weeklySlots) {
      if (slot.dayIndex !== weekday) continue
      windows.push({
        date,
        dayName,
        startMin: slot.startMin,
        endMin: slot.endMin,
        cursor: slot.startMin,
      })
    }
  }
  windows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.startMin - b.startMin))

  const finishedAt = new Map() // taskId → 完成所在的绝对分钟（用于依赖判定）
  const entries = []
  const unscheduled = []

  const dayNumber = (ymd) => {
    const [year, month, day] = ymd.split('-').map(Number)
    return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
  }

  for (const task of ordered) {
    // 依赖必须已经排上，否则顺延到依赖完成之后。
    let earliestAbsolute = Number.NEGATIVE_INFINITY
    let blockedBy = ''
    for (const dependency of task.dependsOn) {
      const finish = finishedAt.get(dependency)
      if (finish === undefined) {
        blockedBy = dependency
        break
      }
      earliestAbsolute = Math.max(earliestAbsolute, finish)
    }
    if (blockedBy !== '') {
      unscheduled.push({ task, reason: `前置任务 ${blockedBy} 未能排期` })
      continue
    }

    let placed = false
    for (const window of windows) {
      const dayStart = dayNumber(window.date) * 1440
      // 依赖完成后才允许开始：把窗口游标推进到依赖完成时刻（若它落在本窗口内）。
      if (earliestAbsolute > dayStart + window.startMin) {
        const earliestCursor = earliestAbsolute - dayStart
        if (earliestCursor >= window.endMin) continue
        if (earliestCursor > window.cursor) window.cursor = earliestCursor
      }
      const available = window.endMin - window.cursor
      if (available < task.minutes) continue

      const startMin = window.cursor
      const endMin = startMin + task.minutes
      window.cursor = endMin
      finishedAt.set(task.id, dayStart + endMin)
      entries.push({
        task,
        date: window.date,
        weekday: window.dayName,
        start: formatHHMM(startMin),
        end: formatHHMM(endMin),
        minutes: task.minutes,
      })
      placed = true
      break
    }
    if (!placed) {
      unscheduled.push({ task, reason: `在 ${plan.weeks} 周内的可用时段里放不下` })
    }
  }

  const dates = entries.map(entry => entry.date).filter(Boolean).sort()
  const span = dates.length === 0
    ? { firstDate: '', lastDate: '', days: 0, totalMinutes: 0 }
    : {
      firstDate: dates[0],
      lastDate: dates[dates.length - 1],
      days: new Set(dates).size,
      totalMinutes: entries.reduce((sum, entry) => sum + entry.minutes, 0),
    }

  // 按日期时间排序输出，便于阅读。
  entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start < b.start ? -1 : a.start > b.start ? 1 : 0))

  return { entries, unscheduled, span }
}

export { DAY_VALUES, formatYMD }
