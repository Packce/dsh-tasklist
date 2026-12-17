import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const ALLOWED = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])
function walkSchema(node, path) {
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    assert.ok(ALLOWED.has(key), `不支持的 schema 关键字 ${path}.${key}`)
    if (key === 'properties') for (const [n, c] of Object.entries(value)) walkSchema(c, `${path}.properties.${n}`)
    else if (key === 'items' || key === 'oneOf') {
      if (Array.isArray(value)) value.forEach((c, i) => walkSchema(c, `${path}.${key}[${i}]`))
      else walkSchema(value, `${path}.${key}`)
    }
  }
}

// ---------- mock ctx ----------
const reg = { tools: [], sections: [], commands: [], routes: [], listeners: {}, listenerOptions: {} }
const fakeCreds = {
  resolve: async (ref) => {
    const map = {
      FEISHU_APP_ID: 'cli_test',
      FEISHU_APP_SECRET: 'secret_test',
      FEISHU_FOLDER_TOKEN: 'fld_test',
      FEISHU_WEB_BASE: 'https://x.feishu.cn',
    }
    return ref in map ? { value: map[ref], source: 'test' } : undefined
  },
}
const ctx = {
  get: (name) => (name === 'credentials' ? fakeCreds : undefined),
  tools: { register: (def) => { reg.tools.push(def); return () => {} } },
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
  on: (name, handler, options) => { reg.listeners[name] = handler; reg.listenerOptions[name] = options; return () => {} },
  inject: (deps, callback) => {
    const fake = {
      effect: (fn) => { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
    }
    if (deps.includes('systemPrompt')) fake.systemPrompt = { section: (s) => reg.sections.push(s) }
    if (deps.includes('commands')) fake.commands = { register: (c) => reg.commands.push(c) }
    if (deps.includes('webServer')) {
      fake.webServer = { register: (route) => { reg.routes.push(route); return () => {} } }
    }
    callback(fake)
  },
}
apply(ctx)

assert.equal(reg.routes.length, 1, '应注册一个 Web 路由')
assert.equal(reg.routes[0].kind, 'prefix')
assert.equal(reg.routes[0].path, '/tasklist/api')
assert.equal(typeof reg.routes[0].handler, 'function')

assert.equal(reg.tools.length, 2, '应注册两个工具')
assert.deepEqual(reg.tools.map(t => t.name), ['tasklist_preview', 'tasklist_publish'])
assert.equal(reg.sections.length, 1)
assert.equal(reg.commands.length, 1)
assert.equal(reg.commands[0].name, 'tasklist')
assert.equal(reg.sections[0].order, 2410)
assert.equal(typeof reg.listeners['user-questions/request'], 'function', '应监听会话提问事件')
assert.equal(typeof reg.listeners['approval/request'], 'function', '应监听审批事件')
assert.equal(reg.listenerOptions['user-questions/request']?.global, true, '会话提问监听必须注册为 global')
assert.equal(reg.listenerOptions['approval/request']?.global, true, '审批监听必须注册为 global')
assert.equal(reg.listenerOptions['user-questions/request']?.prepend, true, '会话提问监听必须 prepend，排在回答方之前')
assert.equal(reg.listenerOptions['approval/request']?.prepend, true, '审批监听必须 prepend，排在回答方之前')
console.log('✓ 注册：2 工具 / 1 指令 / 1 提示段 / 2 个待确认事件监听')

// 会话提问事件：等待确认期间会被记录，事件结束后清理
const { listPending } = await import('../src/pending.js')
let releaseQuestion
const waitingAnswer = new Promise((resolve) => { releaseQuestion = resolve })
const questionPromise = reg.listeners['user-questions/request'](
  { agent: { id: 'sess-1' }, questions: [{ question: '发布这份清单吗？' }] },
  () => waitingAnswer,
)
await Promise.resolve()
const pendingDuring = listPending('sess-1')
assert.equal(pendingDuring.length, 1, '等待确认期间应记录待确认事项')
assert.equal(pendingDuring[0].title, '发布这份清单吗？')
releaseQuestion({ answers: [] })
await questionPromise
assert.equal(listPending('sess-1').length, 0, '事件结束后应清理待确认事项')
console.log('✓ 会话待确认事件记录与清理正常')

for (const tool of reg.tools) {
  assert.equal(typeof tool.execute, 'function', `${tool.name} 缺少 execute`)
  assert.equal(typeof tool.output?.render, 'function', `${tool.name} 缺少 output.render`)
  assert.equal(typeof tool.output?.schema, 'object')
  walkSchema(tool.output.schema, `${tool.name}.output.schema`)
  walkSchema(tool.parameters, `${tool.name}.parameters`)
  const args = {}
  // presentCall 必须返回合法 ToolCallView
  const view = tool.presentCall?.(args)
  if (view !== undefined) assert.equal(typeof view.card, 'string')
}
console.log('✓ 两个工具的 schema 关键字与 output.render 合法')

// ---------- 预览工具 ----------
const sample = {
  title: 'Q1 复盘报告',
  kind: '工作',
  granularity: '中',
  startDate: '2026-12-14',
  weeks: 1,
  weeklySlots: [{ day: '周一', start: '09:00', end: '12:00' }],
  tasks: [
    { id: 'W1', title: '收集各线数据', minutes: 60, priority: 'must', contentRange: 'P12-20', deliverable: '数据汇总表', acceptance: ['覆盖三条业务线'] },
    { id: 'W2', title: '写初稿', minutes: 90, priority: 'must', dependsOn: ['W1'], risks: ['数据口径不一致'] },
    { id: 'W3', title: '评审并定稿', minutes: 45, priority: 'optional', dependsOn: ['W2'], acceptance: ['会上通过'] },
  ],
}
const previewOut = await reg.tools[0].execute(sample, { signal: new AbortController().signal })
assert.equal(previewOut.taskCount, 3)
assert.equal(previewOut.mustCount, 2)
assert.equal(previewOut.totalMinutes, 195)
assert.ok(previewOut.markdown.includes('Q1 复盘报告'))
const blocks = reg.tools[0].output.render(sample, previewOut)
assert.ok(Array.isArray(blocks) && blocks.every(b => typeof b.type === 'string' && typeof b.text === 'string'))
console.log('✓ 预览工具产出与 render 正常')

// ---------- 发布工具：mock fetch ----------
const draftDir = await mkdtemp(join(tmpdir(), 'dsh-tasklist-test-'))
process.env.FEISHU_APP_ID = 'cli_test'
process.env.FEISHU_APP_SECRET = 'secret_test'
process.env.FEISHU_FOLDER_TOKEN = 'fld_test'
process.env.FEISHU_TASKLIST_DRAFT_DIR = draftDir
// 总览状态文件隔离到临时目录，避免污染真实的 ~/.dsh
process.env.FEISHU_TASKLIST_STATE_DIR = draftDir

const calls = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const href = String(url)
  const body = init.body === undefined ? undefined : JSON.parse(init.body)
  calls.push({ url: href, method: init.method ?? 'GET', body })
  const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })

  if (href.includes('/tenant_access_token/internal')) return json({ code: 0, tenant_access_token: 'tok-1', expire: 7200 })
  if (href.endsWith('/open-apis/docx/v1/documents')) return json({ code: 0, data: { document: { document_id: 'doxc1' } } })
  if (href.includes('/blocks/convert')) {
    return json({
      code: 0,
      data: {
        first_level_block_ids: ['b1', 'b2'],
        blocks: [
          { block_id: 'b1', block_type: 3, children: ['c1'], heading1: { elements: [{ text_run: { content: 'x' } }] } },
          { block_id: 'c1', parent_id: 'b1', block_type: 2, text: { elements: [{ text_run: { content: 'y' } }] } },
          { block_id: 'b2', block_type: 31, children: [], table: { property: { row_size: 1 }, merge_info: [{ a: 1 }] } },
        ],
      },
    })
  }
  if (href.includes('/descendant')) return json({ code: 0, data: { children: [] } })
  if (href.endsWith('/open-apis/bitable/v1/apps')) return json({ code: 0, data: { app: { app_token: 'bas1', default_table_id: 'tbl1' } } })
  if (href.includes('/fields') && (init.method ?? 'GET') === 'GET') {
    return json({
      code: 0,
      data: {
        items: [
          { field_id: 'fld_primary', field_name: '文本', type: 1, is_primary: true },
          { field_id: 'fld_status', field_name: '状态', type: 3, is_primary: false },
          { field_id: 'fld_default_select', field_name: '单选', type: 3, is_primary: false },
          { field_id: 'fld_default_date', field_name: '日期', type: 5, is_primary: false },
        ],
      },
    })
  }
  if (href.includes('/fields') && init.method === 'DELETE') return json({ code: 0, data: {} })
  if (href.includes('/fields') && init.method === 'PUT') return json({ code: 0, data: { field: { field_id: 'fld_primary' } } })
  if (href.includes('/fields') && init.method === 'POST') return json({ code: 0, data: { field: { field_id: 'fld_new' } } })
  if (href.includes('/records/search')) {
    // 模拟飞书默认表自带的空白占位行
    return json({
      code: 0,
      data: {
        items: [
          { record_id: 'rec_ph1', fields: {} },
          { record_id: 'rec_ph2', fields: {} },
          { record_id: 'rec_real', fields: { 任务: [{ text: '已有', type: 'text' }] } },
        ],
        has_more: false,
        total: 3,
      },
    })
  }
  if (href.includes('/records/batch_delete')) return json({ code: 0, data: { records: body.records } })
  if (href.includes('/records/batch_create')) return json({ code: 0, data: { records: body.records } })

  // Base v3：视图 / 仪表盘 / 组件，以及 v1 表名列表
  const q = '(\\?|$)'
  if (new RegExp(`/bitable/v1/apps/[^/]+/tables${q}`, 'u').test(href)) {
    return json({ code: 0, data: { items: [{ table_id: 'tbl1', name: '数据表' }] } })
  }
  if (new RegExp(`/views/[^/]+/timebar${q}`, 'u').test(href)) {
    return json({ code: 0, data: {} })
  }
  if (new RegExp(`/views/[^/]+/(visible_fields|group|filter|sort)${q}`, 'u').test(href)) {
    return json({ code: 0, data: {} })
  }
  if (new RegExp(`/base/v3/bases/[^/]+/tables/[^/]+/views${q}`, 'u').test(href)) {
    return init.method === 'POST'
      ? json({ code: 0, data: { id: 'vw_cal', name: body.name, type: body.type } })
      : json({ code: 0, data: { total: 0, views: [] } })
  }
  if (new RegExp(`/base/v3/bases/[^/]+/dashboards${q}`, 'u').test(href)) {
    return init.method === 'POST'
      ? json({ code: 0, data: { dashboard_id: 'dash1', name: body.name } })
      : json({ code: 0, data: { total: 0, items: [] } })
  }
  if (new RegExp(`/dashboards/[^/]+/blocks${q}`, 'u').test(href)) {
    return init.method === 'POST'
      ? json({ code: 0, data: { block_id: `blk_${body.name}`, name: body.name, type: body.type } })
      : json({ code: 0, data: { total: 0, items: [] } })
  }
  throw new Error(`未预期的请求：${init.method ?? 'GET'} ${href}`)
}

try {
  const published = await reg.tools[1].execute(sample, { signal: new AbortController().signal })
  assert.ok(published.documentUrl.includes('doxc1'), published.documentUrl)
  assert.ok(published.bitableUrl.includes('bas1'), published.bitableUrl)
  assert.equal(published.recordCount, 3)
  // 总览首次创建会留一条提示，只断言没有「失败」类问题
  assert.ok(
    published.partial.every(item => !item.includes('失败')),
    `不应有失败项：${published.partial.join(' | ')}`,
  )
  assert.ok(published.overviewUrl.includes('bas1'), published.overviewUrl)

  // 日历时间轴必须绑到带时分的时刻字段，日视图/周视图才看得到
  const timebar = calls.find(c => c.url.includes('/timebar'))
  assert.ok(timebar, '缺少 timebar 配置请求')
  assert.equal(timebar.method, 'PUT', 'timebar 子路由只接受 PUT')
  assert.deepEqual(timebar.body, {
    start_time: '开始时刻',
    end_time: '结束时刻',
    title: '任务',
  }, 'timebar 必须用字段名而非字段 id')

  // 飞书端四象限看板与复盘视图
  const groupCall = calls.find(c => c.method === 'PUT' && c.url.includes('/group'))
  assert.ok(groupCall, '缺少四象限分组配置请求')
  assert.deepEqual(groupCall.body, { group_config: [{ field: '象限', desc: false }] })
  const filterCalls = calls.filter(c => c.method === 'PUT' && c.url.includes('/filter'))
  const quadrantFilter = filterCalls.find(c => Array.isArray(c.body?.conditions)
    && c.body.conditions.some(cond => Array.isArray(cond) && cond[0] === '状态' && cond[1] === '!='))
  assert.ok(quadrantFilter, '缺少四象限排除已完成的筛选')
  assert.ok(JSON.stringify(quadrantFilter.body).includes('纳入四象限'), '四象限视图必须排除未纳入的任务')
  assert.ok(filterCalls.some(c => JSON.stringify(c.body).includes('"=="') && JSON.stringify(c.body).includes('已完成')), '缺少复盘只看已完成的筛选')
  const sortCall = calls.find(c => c.method === 'PUT' && c.url.includes('/sort'))
  assert.ok(sortCall, '缺少复盘排序配置请求')
  assert.deepEqual(sortCall.body, { sort_config: [{ field: '完成时间', desc: true }] })
  const visibleCalls = calls.filter(c => c.method === 'PUT' && c.url.includes('/visible_fields'))
  assert.ok(visibleCalls.some(c => c.body.visible_fields.includes('完成时间')), '复盘视图应包含完成时间列')
  const reviewVisible = visibleCalls.find(c => c.body.visible_fields.includes('完成时间')).body.visible_fields
  assert.ok(reviewVisible.indexOf('内容范围') < reviewVisible.indexOf('优先级'), '复盘视图：内容范围必须在优先级之前')
  assert.ok(reviewVisible.indexOf('优先级') < reviewVisible.indexOf('象限'), '复盘视图：优先级必须在象限之前')
  assert.ok(reviewVisible.indexOf('耗时(分钟)') < reviewVisible.indexOf('完成时间'), '复盘视图：耗时必须在完成时间之前')
  const quadrantVisibleCall = visibleCalls.find(c => c.body.visible_fields.includes('任务编号') && !c.body.visible_fields.includes('完成时间'))
  assert.ok(quadrantVisibleCall, '四象限视图应配置可见字段')
  const quadrantVisible = quadrantVisibleCall.body.visible_fields
  assert.ok(quadrantVisible.indexOf('内容范围') < quadrantVisible.indexOf('优先级'), '四象限视图：内容范围必须在优先级之前')

  // 「未开始」必须配成灰色，环形图分段配色取自选项颜色
  const colorCall = calls.find(c => c.method === 'PUT' && c.url.includes('/base/v3/') && c.url.includes('/fields/'))
  assert.ok(colorCall, '缺少状态字段配色请求')
  const gray = colorCall.body.options.find(o => o.name === '未开始')
  assert.equal(gray.hue, 'Gray', '「未开始」必须是灰色')
  assert.equal(colorCall.body.options.find(o => o.name === '进行中').hue, 'Orange')
  assert.equal(colorCall.body.options.find(o => o.name === '已完成').hue, 'Green')

  // 默认表的空白占位行必须被清掉（只删 fields 为空的，不误删真实记录）
  const delCall = calls.find(c => c.url.includes('/records/batch_delete'))
  assert.ok(delCall, '缺少占位记录清理请求')
  assert.deepEqual(delCall.body.records, ['rec_ph1', 'rec_ph2'], '只应删除空白占位行')

  // 默认表自带的「单选」「日期」列必须被删除，且不能删主字段
  // 总览表也走同一条清理逻辑，所以去重后比较
  const fieldDeletes = calls.filter(c => c.method === 'DELETE' && c.url.includes('/fields/'))
  const deletedFieldIds = [...new Set(fieldDeletes.map(c => c.url.split('/fields/')[1].split('?')[0]))].sort()
  assert.deepEqual(deletedFieldIds, ['fld_default_date', 'fld_default_select'], '应删除两个默认占位列')
  assert.ok(!deletedFieldIds.includes('fld_primary'), '不能删除主字段')

  // 云文档写入体：字段名必须是 descendants，且保留 children、剥离 parent_id / merge_info
  const insert = calls.find(c => c.url.includes('/descendant'))
  assert.ok(insert, '缺少 descendant 写入请求')
  assert.ok(Array.isArray(insert.body.descendants), '请求体必须是 descendants')
  assert.equal(insert.body.descendant, undefined, '不应出现 descendant 单数')
  assert.deepEqual(insert.body.children_id, ['b1', 'b2'])
  const byId = new Map(insert.body.descendants.map(b => [b.block_id, b]))
  assert.deepEqual(byId.get('b1').children, ['c1'], 'children 必须保留')
  assert.equal(byId.get('c1').parent_id, undefined, 'parent_id 必须剥离')
  assert.equal(byId.get('b2').table.merge_info, undefined, 'merge_info 必须剥离')

  // 多维表格：主字段改名 + 其余字段创建 + 记录批量写入
  const rename = calls.find(c => c.method === 'PUT' && c.url.includes('/fields/'))
  assert.equal(rename.body.field_name, '任务')
  const created = calls.filter(c => c.method === 'POST' && c.url.includes('/fields'))
  assert.ok(created.length >= 10, `应创建剩余字段，实际 ${created.length}`)
  const recordsCall = calls.find(c => c.url.includes('/records/batch_create'))
  assert.equal(recordsCall.body.records.length, 3)
  const first = recordsCall.body.records[0].fields
  assert.equal(first['任务编号'], 'W1')
  assert.equal(first['状态'], '未开始')
  assert.equal(first['优先级'], '必做')
  assert.equal(first['内容范围'], 'P12-20')

  // 本地草稿
  const draft = await readFile(published.draftPath, 'utf8')
  assert.ok(draft.includes('# Q1 复盘报告'))
  assert.ok(draft.includes('## 三、任务明细'))
  console.log('✓ 发布链路：文档 → 表格 → 记录 → 草稿 全部命中')
  console.log('  草稿：', published.draftPath)
} finally {
  globalThis.fetch = realFetch
}

// ---------- 缺凭据时不静默 ----------
// 直接调 publishPlan 并关闭注册表回退，避免本机真实变量干扰断言。
const { publishPlan } = await import('../src/publish.js')
const { normalizePlan } = await import('../src/model.js')
const { scheduleTasks } = await import('../src/schedule.js')
const missingCase = normalizePlan(sample)
const missingScheduled = scheduleTasks(missingCase.plan)

globalThis.fetch = async () => { throw new Error('不应发起网络请求') }
try {
  await assert.rejects(
    () => publishPlan(missingCase.plan, missingScheduled, [], {
      env: { FEISHU_TASKLIST_DRAFT_DIR: draftDir },
      registryFallback: false,
    }),
    (error) => {
      assert.ok(error.message.includes('FEISHU_APP_SECRET'), error.message)
      return true
    },
  )
  console.log('✓ 缺凭据时报错且不联网')
} finally {
  globalThis.fetch = realFetch
}

// ---------- 指令处理 ----------
const steered = []
const agent = { steer: (message) => steered.push(message) }
const ok = reg.commands[0].handler({ agent, rawInput: '学习 《线性代数》第三章 中 周一至五 20:00-22:00', attachments: [] })
assert.equal(ok.kind, 'success')
assert.equal(steered.length, 1)
assert.equal(steered[0].role, 'user')
assert.ok(steered[0].content[0].text.includes('tasklist_preview'))
assert.equal(typeof steered[0].id, 'string')

const empty = reg.commands[0].handler({ agent, rawInput: '   ', attachments: [] })
assert.equal(empty.kind, 'error')
assert.ok(empty.text.includes('/tasklist'))

const noGran = reg.commands[0].handler({ agent, rawInput: '工作 写周报', attachments: [] })
assert.equal(noGran.kind, 'success')
assert.ok(steered[1].content[0].text.includes('请先向我提问'), steered[1].content[0].text)
console.log('✓ 指令：注入模型消息、空参数报错、缺粒度要求提问')

console.log('\n全部通过')
