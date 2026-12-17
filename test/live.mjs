/**
 * 真实飞书端到端验证：用插件自身的发布路径跑一次完整写入。
 * 凭据从环境变量读取（FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_FOLDER_TOKEN），
 * 不会被写入日志或仓库。
 */
import { normalizePlan } from '../src/model.js'
import { scheduleTasks } from '../src/schedule.js'
import { publishPlan } from '../src/publish.js'

const raw = {
  title: '插件端到端自检',
  kind: '工作',
  granularity: '细',
  startDate: '2026-12-14',
  weeks: 1,
  weeklySlots: [{ day: '周一', start: '09:00', end: '11:00' }],
  tasks: [
    { id: 'T1', title: '验证云文档写入', minutes: 15, priority: 'must', goal: '文档里能看到表格', acceptance: ['表格行数正确'] },
    { id: 'T2', title: '验证多维表格写入', minutes: 20, priority: 'optional', dependsOn: ['T1'], risks: ['字段类型不匹配'] },
  ],
}

const { plan, warnings } = normalizePlan(raw)
const scheduled = scheduleTasks(plan)

// 记录每个请求的方法/路径/业务码，不记录任何含密钥的请求体。
const log = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const response = await realFetch(url, init)
  const clone = response.clone()
  let code
  try {
    const payload = await clone.json()
    code = payload?.code
  } catch { /* 非 JSON */ }
  const href = String(url).replace(/^https:\/\/open\.feishu\.cn/u, '')
  log.push(`${init.method ?? 'GET'} ${href.split('?')[0]} -> code=${code ?? '?'}`)
  return response
}

try {
  const result = await publishPlan(plan, scheduled, warnings, { env: process.env })
  console.log('=== 请求序列 ===')
  for (const line of log) console.log('  ' + line)
  console.log('=== 结果 ===')
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.log('=== 请求序列 ===')
  for (const line of log) console.log('  ' + line)
  console.log('=== 失败 ===')
  console.log(error?.message ?? String(error))
  process.exitCode = 1
} finally {
  globalThis.fetch = realFetch
}
