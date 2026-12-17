/**
 * dsh-tasklist —— Markdown 渲染。
 *
 * 生成两份文本：
 *  - document：写入飞书云文档的完整清单（markdown，交给飞书 blocks/convert）。
 *  - preview：会话里先给用户确认的预览（比文档紧凑）。
 */

const PRIORITY_LABEL = { must: '必做', optional: '可选' }

/** 表格单元格转义：竖线会破坏飞书表格解析。 */
function cell(text) {
  return String(text ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')
}

/** 分钟 → 「1 小时 30 分」。 */
export function humanMinutes(minutes) {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return `${rest} 分钟`
  if (rest === 0) return `${hours} 小时`
  return `${hours} 小时 ${rest} 分`
}

/** 把任务按日期分组。 */
function groupByDate(entries) {
  const groups = new Map()
  for (const entry of entries) {
    const key = entry.date === '' ? '未排期' : entry.date
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(entry)
  }
  return groups
}

/**
 * 渲染完整飞书文档 markdown。
 * @param plan - 归一化后的 plan。
 * @param scheduled - scheduleTasks 的返回值。
 * @param warnings - 校验警告。
 */
export function renderDocument(plan, scheduled, warnings = []) {
  const lines = []
  const { tasks } = plan
  const mustCount = tasks.filter(task => task.priority === 'must').length
  const totalMinutes = tasks.reduce((sum, task) => sum + task.minutes, 0)

  lines.push(`# ${plan.title}`)
  lines.push('')

  const meta = [
    `**类型**：${plan.kind}`,
    `**粒度**：${plan.granularity}（${granularityHint(plan.granularity)}）`,
    `**任务数**：${tasks.length} 项（必做 ${mustCount} 项）`,
    `**总耗时**：${humanMinutes(totalMinutes)}`,
  ]
  if (plan.startDate !== '') meta.push(`**起始日期**：${plan.startDate}`)
  if (plan.weeklySlots.length > 0) {
    meta.push(`**可用时段**：${plan.weeklySlots.map(slot => `${slot.day} ${slot.start}-${slot.end}`).join('；')}`)
  }
  if (plan.source !== '') meta.push(`**资料来源**：${plan.source}`)
  meta.push(`**四象限**：${plan.includeInQuadrant === false ? '不加入' : '加入'}`)
  lines.push(meta.join('  \n'))
  lines.push('')

  lines.push('## 一、任务总表')
  lines.push('')
  lines.push('| 编号 | 任务 | 内容范围 | 耗时 | 优先级 | 依赖 | 计划时间 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  const slotByTask = new Map(scheduled.entries.map(entry => [entry.task.id, entry]))
  for (const task of tasks) {
    const entry = slotByTask.get(task.id)
    const when = entry === undefined
      ? '待排期'
      : entry.date === '' ? '待排期' : `${entry.weekday} ${entry.date} ${entry.start}-${entry.end}`
    const depends = task.dependsOn.length === 0 ? '—' : task.dependsOn.join('、')
    lines.push(`| ${cell(task.id)} | ${cell(task.title)} | ${cell(task.contentRange)} | ${humanMinutes(task.minutes)} | ${PRIORITY_LABEL[task.priority]} | ${cell(depends)} | ${cell(when)} |`)
  }
  lines.push('')

  if (scheduled.entries.some(entry => entry.date !== '')) {
    lines.push('## 二、日程安排')
    lines.push('')
    for (const [date, group] of groupByDate(scheduled.entries)) {
      const weekday = group[0].weekday
      lines.push(`### ${date}${weekday === '' ? '' : `（${weekday}）`}`)
      lines.push('')
      for (const entry of group) {
        const time = entry.date === '' ? '待排期' : `${entry.start}-${entry.end}`
        lines.push(`- [ ] **${time}** ${entry.task.title}（${humanMinutes(entry.minutes)}）`)
      }
      lines.push('')
    }
  }

  lines.push('## 三、任务明细')
  lines.push('')
  for (const task of tasks) {
    lines.push(`### ${task.id}　${task.title}`)
    lines.push('')
    const entry = slotByTask.get(task.id)
    const when = entry === undefined || entry.date === ''
      ? '待排期'
      : `${entry.date} ${entry.start}-${entry.end}`
    lines.push(`- **耗时**：${humanMinutes(task.minutes)}　**优先级**：${PRIORITY_LABEL[task.priority]}　**计划时间**：${when}`)
    if (task.contentRange !== '') lines.push(`- **内容范围**：${task.contentRange}`)
    if (task.dependsOn.length > 0) lines.push(`- **前置任务**：${task.dependsOn.join('、')}`)
    if (task.goal !== '') lines.push(`- **完成标志**：${task.goal}`)

    if (task.steps.length > 0) {
      lines.push('- **执行步骤**：')
      for (const step of task.steps) lines.push(`  - ${step}`)
    }
    if (task.knowledge.length > 0) {
      lines.push('- **知识点**：')
      for (const item of task.knowledge) lines.push(`  - ${item}`)
    }
    if (task.selfTest.length > 0) {
      lines.push('- **自测题**：')
      for (const item of task.selfTest) lines.push(`  - ${item}`)
    }
    if (task.review.length > 0) {
      lines.push('- **复习节点**：')
      for (const item of task.review) lines.push(`  - ${item}`)
    }
    if (task.deliverable !== '') lines.push(`- **交付物**：${task.deliverable}`)
    if (task.acceptance.length > 0) {
      lines.push('- **验收标准**：')
      for (const item of task.acceptance) lines.push(`  - ${item}`)
    }
    if (task.risks.length > 0) {
      lines.push('- **风险点**：')
      for (const item of task.risks) lines.push(`  - ${item}`)
    }
    lines.push('')
  }

  if (scheduled.unscheduled.length > 0) {
    lines.push('## 四、未能排期的任务')
    lines.push('')
    for (const item of scheduled.unscheduled) {
      lines.push(`- ${item.task.id} ${item.task.title}：${item.reason}`)
    }
    lines.push('')
  }

  if (warnings.length > 0) {
    lines.push('## 附：校验提示')
    lines.push('')
    for (const warning of warnings) lines.push(`- ${warning}`)
    lines.push('')
  }

  return lines.join('\n')
}

function granularityHint(granularity) {
  if (granularity === '粗') return '60~120 分钟/任务'
  if (granularity === '细') return '15~30 分钟/任务'
  return '30~60 分钟/任务'
}

/**
 * 渲染会话内预览（比文档紧凑，只到任务级）。
 * @param plan - 归一化后的 plan。
 * @param scheduled - scheduleTasks 的返回值。
 * @param warnings - 校验警告。
 */
export function renderPreview(plan, scheduled, warnings = []) {
  const lines = []
  const { tasks } = plan
  const totalMinutes = tasks.reduce((sum, task) => sum + task.minutes, 0)
  const mustCount = tasks.filter(task => task.priority === 'must').length

  lines.push(`## ${plan.title}`)
  lines.push('')
  lines.push(`${plan.kind}清单 · ${plan.granularity}粒度 · ${tasks.length} 项任务（必做 ${mustCount}） · 合计 ${humanMinutes(totalMinutes)} · 四象限：${plan.includeInQuadrant === false ? '不加入' : '加入'}`)
  if (plan.startDate !== '') lines.push(`起始日期 ${plan.startDate}`)
  lines.push('')
  lines.push('| 编号 | 任务 | 内容范围 | 耗时 | 优先级 | 依赖 | 计划时间 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  const slotByTask = new Map(scheduled.entries.map(entry => [entry.task.id, entry]))
  for (const task of tasks) {
    const entry = slotByTask.get(task.id)
    const when = entry === undefined || entry.date === ''
      ? '待排期'
      : `${entry.weekday} ${entry.start}-${entry.end}`
    const depends = task.dependsOn.length === 0 ? '—' : task.dependsOn.join('、')
    lines.push(`| ${cell(task.id)} | ${cell(task.title)} | ${cell(task.contentRange)} | ${humanMinutes(task.minutes)} | ${PRIORITY_LABEL[task.priority]} | ${cell(depends)} | ${cell(when)} |`)
  }
  if (scheduled.unscheduled.length > 0) {
    lines.push('')
    lines.push(`> 有 ${scheduled.unscheduled.length} 项任务在 ${plan.weeks} 周内排不下，详见文档末尾。`)
  }
  if (warnings.length > 0) {
    lines.push('')
    for (const warning of warnings) lines.push(`> ⚠️ ${warning}`)
  }
  return lines.join('\n')
}
