import assert from 'node:assert/strict'
import { normalizePlan, PLAN_PARAMETERS, GRANULARITY_RANGE } from '../src/model.js'
import { scheduleTasks, orderTasks } from '../src/schedule.js'
import { renderDocument, renderPreview, humanMinutes } from '../src/render.js'
import { parseCommandInput, parseSlots, buildInstruction } from '../index.js'
import { createInboxTask, deriveQuadrant, syncOverviewRecords, listOverviewTasks } from '../src/overview.js'

// ---------- 1. schema 里只出现受支持的 JSON Schema 关键字 ----------
const ALLOWED = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])
function walkSchema(node, path) {
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    assert.ok(ALLOWED.has(key), `不支持的 schema 关键字 ${path}.${key}`)
    if (key === 'properties') {
      for (const [name, child] of Object.entries(value)) walkSchema(child, `${path}.properties.${name}`)
    } else if (key === 'items' || key === 'oneOf') {
      if (Array.isArray(value)) value.forEach((child, i) => walkSchema(child, `${path}.${key}[${i}]`))
      else walkSchema(value, `${path}.${key}`)
    }
  }
}
walkSchema(PLAN_PARAMETERS, 'parameters')
console.log('✓ schema 关键字合法')

// ---------- 2. 归一化 ----------
const raw = {
  title: '《线性代数》第三章 学习清单',
  kind: '学习',
  granularity: '中',
  startDate: '2026-12-14',
  weeks: 2,
  weeklySlots: [
    { day: '周一', start: '20:00', end: '22:00' },
    { day: '周三', start: '20:00', end: '22:00' },
  ],
  tasks: [
    { id: 'T1', title: '通读 3.1 向量空间定义', minutes: 45, priority: 'must', contentRange: 'P45-60', goal: '能复述八条公理', knowledge: ['向量空间公理'], selfTest: ['举一个不是向量空间的集合'] },
    { id: 'T2', title: '做 3.1 课后练习 1-8', minutes: 60, priority: 'must', dependsOn: ['T1'], steps: ['先做奇数题', '订正错题'] },
    { id: 'T3', title: '整理错题本', minutes: 30, priority: 'optional', dependsOn: ['T2'], review: ['一周后重做错题'] },
    { id: 'T4', title: '预习 3.2 线性无关', minutes: 30, priority: 'optional', dependsOn: ['T2'] },
  ],
}
const { plan, warnings } = normalizePlan(raw)
assert.equal(plan.tasks.length, 4)
assert.equal(plan.granularity, '中')
assert.equal(plan.startDate, '2026-12-14')
assert.equal(plan.tasks[0].contentRange, 'P45-60')
console.log('✓ 归一化通过，warnings =', warnings.length)

// ---------- 3. 校验：重复编号 ----------
assert.throws(() => normalizePlan({ ...raw, tasks: [raw.tasks[0], raw.tasks[0]] }), /任务编号重复/)
console.log('✓ 重复编号被拒绝')

// ---------- 4. 校验：不存在的依赖降级为警告 ----------
const bad = normalizePlan({
  title: 'x', kind: '工作', granularity: '细',
  tasks: [{ id: 'A', title: 'a', minutes: 20, priority: 'must', dependsOn: ['ZZ'] }],
})
assert.equal(bad.plan.tasks[0].dependsOn.length, 0)
assert.ok(bad.warnings.some(w => w.includes('ZZ')))
console.log('✓ 未知依赖降级为警告')

// ---------- 5. 依赖环 ----------
const cyc = normalizePlan({
  title: 'x', kind: '工作', granularity: '细',
  tasks: [
    { id: 'A', title: 'a', minutes: 20, priority: 'must', dependsOn: ['B'] },
    { id: 'B', title: 'b', minutes: 20, priority: 'must', dependsOn: ['A'] },
  ],
})
assert.ok(cyc.warnings.some(w => w.includes('环')))
console.log('✓ 依赖环被检出')

// ---------- 6. 排期满足依赖且不超时段 ----------
const scheduled = scheduleTasks(plan)
assert.equal(scheduled.unscheduled.length, 0, JSON.stringify(scheduled.unscheduled.map(u => u.reason)))
const entryOf = id => scheduled.entries.find(e => e.task.id === id)
for (const task of plan.tasks) {
  const entry = entryOf(task.id)
  assert.ok(entry, `任务 ${task.id} 未排期`)
  assert.equal(entry.date !== '', true)
  // 单日内不跨时段：结束时间不应超过 22:00
  assert.ok(entry.end <= '22:00', `${task.id} 结束 ${entry.end} 超过时段`)
  for (const dep of task.dependsOn) {
    const depEntry = entryOf(dep)
    assert.ok(depEntry, `依赖 ${dep} 未排期`)
    const depKey = `${depEntry.date} ${depEntry.end}`
    const selfKey = `${entry.date} ${entry.start}`
    assert.ok(depKey <= selfKey, `${task.id} 排在依赖 ${dep} 之前`)
  }
}
for (const entry of scheduled.entries) assert.equal([20, 21, 22].length > 0 && (entry.start >= '20:00'), true)
console.log('✓ 排期满足依赖与时段：', scheduled.entries.map(e => `${e.task.id}@${e.date} ${e.start}-${e.end}`).join(', '))

// ---------- 7. 周末不排（只给了周一/周三） ----------
for (const entry of scheduled.entries) {
  assert.ok(['周一', '周三'].includes(entry.weekday), `意外的星期 ${entry.weekday}`)
}
console.log('✓ 只落在用户给出的星期')

// ---------- 8. 渲染 ----------
const doc = renderDocument(plan, scheduled, warnings)
assert.ok(doc.startsWith('# 《线性代数》第三章 学习清单'))
assert.ok(doc.includes('## 一、任务总表'))
assert.ok(doc.includes('## 三、任务明细'))
assert.ok(doc.includes('| T1 |'))
assert.ok(doc.includes('**内容范围**：P45-60'))
const preview = renderPreview(plan, scheduled, warnings)
assert.ok(preview.includes('| T1 |'))
assert.ok(preview.includes('P45-60'))
assert.equal(humanMinutes(90), '1 小时 30 分')
assert.equal(humanMinutes(45), '45 分钟')
console.log('✓ 渲染正常，文档', doc.length, '字符')

// ---------- 9. 时段解析 ----------
const s1 = parseSlots('周一至五 20:00-22:00')
assert.equal(s1.length, 5)
assert.deepEqual(s1.map(s => s.day), ['周一', '周二', '周三', '周四', '周五'])
const s2 = parseSlots('周一至周五 19:30-21:00')
assert.equal(s2.length, 5)
assert.equal(s2[0].start, '19:30')
console.log('✓ 周段解析：', s1.map(s => s.day).join('/'))

// ---------- 10. 指令解析 ----------
const parsed = parseCommandInput('学习 《线性代数》第三章 中 周一至五 20:00-22:00')
assert.equal(parsed.kind, '学习')
assert.equal(parsed.granularity, '中')
assert.equal(parsed.slots.length, 5)
const noGran = parseCommandInput('工作 写周报')
assert.equal(noGran.granularity, undefined)
const instruction = buildInstruction(noGran, ['粒度（粗 / 中 / 细）'])
assert.ok(instruction.includes('请先向我提问'))
console.log('✓ 指令解析与缺参提示正常')

// ---------- 11. 粒度区间自洽 ----------
assert.deepEqual(GRANULARITY_RANGE['细'], [15, 30])
console.log('✓ 粒度区间自洽')

// ---------- 12. orderTasks 尊重 must 优先 ----------
const ordered = orderTasks(plan.tasks)
assert.ok(ordered.findIndex(t => t.id === 'T3') > ordered.findIndex(t => t.id === 'T2'))
console.log('✓ 任务排序尊重依赖')

// ---------- 13. 四象限自动推导 ----------
const now = Date.parse('2026-12-17T09:00:00+08:00')
const todayMs = Date.UTC(2026, 11, 17)
const futureMs = Date.UTC(2026, 11, 20)
assert.equal(deriveQuadrant({ important: true, date: todayMs, now }), '重要且紧急')
assert.equal(deriveQuadrant({ important: true, date: futureMs, now }), '重要不紧急')
assert.equal(deriveQuadrant({ important: false, date: todayMs, now }), '紧急不重要')
assert.equal(deriveQuadrant({ important: false, date: undefined, now }), '不重要不紧急')
console.log('✓ 四象限自动推导正确')

// ---------- 14. 一句话录入创建临时任务 ----------
let createdFields = null
const fakeClient = {
  searchRecords: async () => [{ record_id: 'r0', fields: { 任务编号: 'Q7', 任务: '已有任务' } }],
  batchCreateRecords: async (_app, _table, records) => {
    createdFields = records[0]
    return 1
  },
}
const inbox = await createInboxTask(fakeClient, 'app', 'tbl', {
  title: '写周报',
  date: '2026-12-17',
  start: '10:00',
  priority: 'must',
}, now)
assert.equal(inbox.code, 'Q8')
assert.equal(inbox.quadrant, '重要且紧急')
assert.equal(createdFields.所属清单, '临时任务')
assert.equal(createdFields.优先级, '必做')
assert.equal(createdFields.状态, '未开始')
assert.equal(createdFields.任务编号, 'Q8')
assert.equal(createdFields.开始时刻, Date.parse('2026-12-17T10:00:00+08:00'))
assert.equal(createdFields.结束时刻, Date.parse('2026-12-17T10:30:00+08:00'))
console.log('✓ 一句话录入字段与编号正确')

// ---------- 15. 大型清单必须明确是否加入四象限 ----------
const largeRaw = {
  title: '整本书学习清单',
  kind: '学习',
  granularity: '细',
  tasks: Array.from({ length: 15 }, (_, i) => ({
    id: `B${i + 1}`,
    title: `第 ${i + 1} 节`,
    minutes: 20,
    priority: 'must',
  })),
}
assert.throws(() => normalizePlan(largeRaw), /大型清单.*四象限/)
const excludedPlan = normalizePlan({ ...largeRaw, includeInQuadrant: false })
assert.equal(excludedPlan.plan.includeInQuadrant, false)
assert.ok(renderPreview(excludedPlan.plan, scheduleTasks(excludedPlan.plan), excludedPlan.warnings).includes('四象限：不加入'))
const includedPlan = normalizePlan({ ...largeRaw, includeInQuadrant: true })
assert.equal(includedPlan.plan.includeInQuadrant, true)
console.log('✓ 大型清单需显式选择是否加入四象限')

// ---------- 16. includeInQuadrant=false 写入总览表，且保留完成留痕 ----------
const smallRaw = {
  title: '小清单',
  kind: '学习',
  granularity: '细',
  includeInQuadrant: false,
  startDate: '2026-12-17',
  weeks: 1,
  tasks: [{ id: 'S1', title: '读一节', minutes: 20, priority: 'must' }],
}
const smallPlan = normalizePlan(smallRaw).plan
const smallScheduled = scheduleTasks(smallPlan)
let syncedRecords = []
const fakeOverviewClient = {
  searchRecords: async () => [{
    record_id: 'old1',
    fields: {
      清单ID: '小清单@2026-12-17',
      任务编号: 'S1',
      状态: '已完成',
      完成时间: 123456,
      原计划日期: '2026-12-16',
    },
  }],
  batchDeleteRecords: async () => 0,
  batchCreateRecords: async (_app, _table, records) => {
    syncedRecords = records
    return records.length
  },
}
await syncOverviewRecords(fakeOverviewClient, 'app', 'tbl', smallPlan, smallScheduled, '小清单@2026-12-17')
assert.equal(syncedRecords[0]['纳入四象限'], '否')
assert.equal(syncedRecords[0]['状态'], '已完成')
assert.equal(syncedRecords[0]['完成时间'], 123456)
assert.equal(syncedRecords[0]['原计划日期'], '2026-12-16')
console.log('✓ 不加入四象限标记与完成留痕正确')

const mapped = await listOverviewTasks({
  searchRecords: async () => [{
    record_id: 'r1',
    fields: {
      任务: '读一节',
      任务编号: 'T1',
      状态: '未开始',
      优先级: '必做',
      纳入四象限: '否',
    },
  }],
}, 'app', 'tbl')
assert.equal(mapped[0].inQuadrant, false)
assert.equal(mapped[0].quadrant, '重要不紧急')
console.log('✓ 总览任务能正确读取「纳入四象限」标记')

console.log('\n全部通过')
