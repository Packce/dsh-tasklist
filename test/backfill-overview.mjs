/**
 * 一次性补录：把已发布的单清单多维表格同步进「任务清单总览」。
 * 只读原表、写总览，不会新建文档。
 *
 * 需要以下环境变量（均不写入源码）：
 *   FEISHU_APP_ID / FEISHU_APP_SECRET
 *   FEISHU_FOLDER_TOKEN            目标文件夹 token
 *   FEISHU_OVERVIEW_APP_TOKEN      「任务清单总览」的 app_token
 *   FEISHU_OVERVIEW_TABLE_ID       总览表的 table_id
 */
const appId = process.env.FEISHU_APP_ID ?? ''
const appSecret = process.env.FEISHU_APP_SECRET ?? ''
const base = process.env.FEISHU_BASE_URL ?? 'https://open.feishu.cn'

const OVERVIEW = {
  app: process.env.FEISHU_OVERVIEW_APP_TOKEN ?? '',
  table: process.env.FEISHU_OVERVIEW_TABLE_ID ?? '',
}
const FOLDER = process.env.FEISHU_FOLDER_TOKEN ?? ''
if (!appId || !appSecret || !OVERVIEW.app || !OVERVIEW.table || !FOLDER) {
  console.error('缺少环境变量：需要 FEISHU_APP_ID、FEISHU_APP_SECRET、FEISHU_FOLDER_TOKEN、FEISHU_OVERVIEW_APP_TOKEN、FEISHU_OVERVIEW_TABLE_ID')
  process.exit(1)
}

const token = (await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
}).then(r => r.json())).tenant_access_token

const api = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return r.json()
}

const textOf = v => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(x => x?.text ?? '').join('') : '')

// 自动发现文件夹里的所有清单多维表格（排除总览表本身）
const listing = await api('GET', `/open-apis/drive/v1/files?folder_token=${FOLDER}&page_size=100`)
const sources = []
for (const file of listing.data?.files ?? []) {
  if (file.type !== 'bitable' || file.name === '00-系列总览' || file.name === '任务清单总览' || file.name === '00-拖延记录') continue
  const tables = await api('GET', `/open-apis/bitable/v1/apps/${file.token}/tables?page_size=20`)
  const table = tables.data?.items?.[0]
  if (table !== undefined) sources.push({ app: file.token, table: table.table_id, name: file.name })
}
console.log(`发现 ${sources.length} 份清单表`)

const toMillis = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(ymd ?? '')
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined
}

/** 本地时间（+08:00）→ 绝对毫秒，供日历 timebar 使用。 */
const localMillis = (ymd, hhmm) => {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(ymd ?? '')
  const tm = /^(\d{1,2}):(\d{2})$/u.exec(hhmm ?? '')
  if (dm === null || tm === null) return undefined
  return Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]))
    - Number(process.env.FEISHU_TZ_OFFSET_MINUTES ?? 480) * 60_000
}

// 读出总览已有记录，用于幂等清理
const ovRecords = await api('POST', `/open-apis/bitable/v1/apps/${OVERVIEW.app}/tables/${OVERVIEW.table}/records/search?page_size=500`, {})
if (ovRecords.code !== 0) { console.log('读总览失败', ovRecords); process.exit(1) }

for (const src of sources) {
  const recs = await api('POST', `/open-apis/bitable/v1/apps/${src.app}/tables/${src.table}/records/search?page_size=500`, {})
  if (recs.code !== 0) { console.log(`读源表失败 ${src.name}`, recs); continue }

  const title = src.name.replace(/ · 任务表$/u, '')
  // 只补录真正有任务编号与标题的记录，跳过表格底部的半空行
  const rows = recs.data.items.filter(r =>
    textOf(r.fields?.任务编号) !== '' && textOf(r.fields?.任务) !== '')
  const dates = rows.map(r => textOf(r.fields?.计划日期)).filter(Boolean).sort()
  const startDate = dates[0] ?? ''
  const listId = `${title}@${startDate}`
  console.log(`源: ${title}`)
  console.log(`  记录 ${rows.length} 条，起始日期 ${startDate}，清单ID ${listId}`)

  // 清掉同一清单的历史记录
  const stale = ovRecords.data.items.filter(r => textOf(r.fields?.清单ID) === listId).map(r => r.record_id)
  if (stale.length > 0) {
    await api('POST', `/open-apis/bitable/v1/apps/${OVERVIEW.app}/tables/${OVERVIEW.table}/records/batch_delete`, { records: stale })
    console.log(`  删除旧记录 ${stale.length} 条`)
  }

  const payload = rows.map((r) => {
    const f = r.fields
    const date = textOf(f?.计划日期)
    const note = textOf(f?.备注)
    // 单清单表的「备注」形如：知识点：a；b | 自测：c；d | 步骤：e → f | 复习：g
    // 先按 ' | ' 分段，再按标签前缀取值，避免漏掉「没有步骤只有复习」的情况。
    const segments = note.split(' | ')
    const seg = (label) => {
      const hit = segments.find(s => s.startsWith(`${label}：`))
      return hit === undefined ? '' : hit.slice(label.length + 1).trim()
    }
    const fields = {
      任务: textOf(f?.任务),
      所属清单: title,
      清单ID: listId,
      任务编号: textOf(f?.任务编号),
      '耗时(分钟)': Number(f?.['耗时(分钟)'] ?? 0),
      内容范围: textOf(f?.内容范围),
      优先级: textOf(f?.优先级) || '可选',
      状态: '未开始',
      完成标志: textOf(f?.完成标志),
      知识点: seg('知识点'),
      自测题: seg('自测'),
      依赖: textOf(f?.依赖),
      执行步骤: seg('步骤'),
      复习节点: seg('复习'),
      交付物: seg('交付物'),
      验收标准: seg('验收'),
      风险: seg('风险'),
    }
    const millis = toMillis(date)
    if (millis !== undefined) fields.计划日期 = millis
    const startMs = localMillis(date, textOf(f?.开始))
    const endMs = localMillis(date, textOf(f?.结束))
    if (startMs !== undefined) fields.开始时刻 = startMs
    if (endMs !== undefined) fields.结束时刻 = endMs
    return { fields }
  })

  const created = await api('POST', `/open-apis/bitable/v1/apps/${OVERVIEW.app}/tables/${OVERVIEW.table}/records/batch_create`, { records: payload })
  console.log(`  写入总览 code=${created.code} 条数=${payload.length}`)
}

const after = await api('POST', `/open-apis/bitable/v1/apps/${OVERVIEW.app}/tables/${OVERVIEW.table}/records/search?page_size=500`, {})
console.log(`\n总览现有记录: ${after.data.total}`)
const byList = new Map()
for (const r of after.data.items) {
  const key = textOf(r.fields?.所属清单) || '(空)'
  byList.set(key, (byList.get(key) ?? 0) + 1)
}
for (const [k, v] of byList) console.log(`  ${k}: ${v} 条`)
