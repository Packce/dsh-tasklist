/**
 * dsh-tasklist —— 飞书开放平台客户端。
 *
 * 只用全局 fetch 与 node: 内置模块，不依赖任何第三方包。
 * 覆盖：tenant_access_token、docx 创建与 markdown 转块写入、
 * 多维表格创建 + 字段 + 批量记录。
 */

const DEFAULT_BASE = 'https://open.feishu.cn'
const RETRYABLE_CODES = new Set([99991400]) // 飞书「请求过于频繁」

/** 飞书接口错误。 */
export class FeishuError extends Error {
  constructor(message, { status, code, method, path } = {}) {
    super(message)
    this.name = 'FeishuError'
    this.status = status
    this.code = code
    this.method = method
    this.path = path
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 一次飞书客户端（绑定凭据 + 可取消信号）。 */
export class FeishuClient {
  constructor({ appId, appSecret, baseUrl = DEFAULT_BASE, webBase, signal, logger } = {}) {
    if (typeof appId !== 'string' || appId === '') throw new FeishuError('缺少 FEISHU_APP_ID。')
    if (typeof appSecret !== 'string' || appSecret === '') throw new FeishuError('缺少 FEISHU_APP_SECRET。')
    this.appId = appId
    this.appSecret = appSecret
    this.baseUrl = baseUrl.replace(/\/+$/u, '')
    // 控制台域名（如 https://xxx.feishu.cn）与 API 域名不同，链接必须用它拼。
    this.webBase = (typeof webBase === 'string' && webBase !== ''
      ? webBase
      : this.baseUrl.replace('open.', '')).replace(/\/+$/u, '')
    this.signal = signal
    this.logger = logger
    this.token = ''
    this.tokenExpiresAt = 0
  }

  /** 取（并缓存）tenant_access_token。 */
  async ensureToken() {
    const now = Date.now()
    if (this.token !== '' && now < this.tokenExpiresAt - 60_000) return this.token
    const data = await this.request('/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      body: { app_id: this.appId, app_secret: this.appSecret },
      auth: false,
    })
    const token = data?.tenant_access_token
    if (typeof token !== 'string' || token === '') {
      throw new FeishuError('飞书未返回 tenant_access_token，请检查 app_id / app_secret 是否正确、应用是否已发布。')
    }
    this.token = token
    this.tokenExpiresAt = now + Math.max(60, Number(data?.expire ?? 7200)) * 1000
    return token
  }

  /** 发一个飞书请求并解包 code/msg/data。 */
  async request(path, { method = 'GET', body, query, auth = true, retries = 3 } = {}) {
    let url = `${this.baseUrl}${path}`
    if (query !== undefined) {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) search.set(key, String(value))
      }
      const suffix = search.toString()
      if (suffix !== '') url += `?${suffix}`
    }

    let lastError
    for (let attempt = 0; attempt < retries; attempt += 1) {
      const headers = { 'Content-Type': 'application/json; charset=utf-8' }
      if (auth) headers.Authorization = `Bearer ${await this.ensureToken()}`

      let response
      try {
        response = await fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: this.signal,
        })
      } catch (error) {
        if (this.signal?.aborted === true) throw error
        lastError = new FeishuError(`飞书请求失败（网络）：${error instanceof Error ? error.message : String(error)}`, { method, path })
        await sleep(400 * (attempt + 1))
        continue
      }

      const text = await response.text()
      let payload
      try {
        payload = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new FeishuError(`飞书返回了非 JSON 响应（HTTP ${response.status}）。`, { status: response.status, method, path })
      }

      if (response.status === 429 || RETRYABLE_CODES.has(payload?.code)) {
        const retryAfter = Number(response.headers.get('retry-after') ?? 0)
        await sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1200) * (attempt + 1))
        lastError = new FeishuError('飞书接口限流。', { status: response.status, method, path })
        continue
      }

      const code = payload?.code
      if (code !== undefined && code !== 0) {
        const message = payload?.msg ?? '未知错误'
        throw new FeishuError(`飞书接口 ${method} ${path} 失败（code=${code}，HTTP ${response.status}）：${message}`, {
          status: response.status,
          code,
          method,
          path,
        })
      }
      if (!response.ok) {
        throw new FeishuError(`飞书接口 ${method} ${path} 返回 HTTP ${response.status}：${text.slice(0, 400)}`, {
          status: response.status,
          method,
          path,
        })
      }
      return payload?.data ?? payload
    }
    throw lastError ?? new FeishuError('飞书请求重试耗尽。', { method, path })
  }

  /** 创建云文档，返回 document_id。 */
  async createDocument({ title, folderToken }) {
    const body = { title }
    if (typeof folderToken === 'string' && folderToken !== '') body.folder_token = folderToken
    const data = await this.request('/open-apis/docx/v1/documents', { method: 'POST', body })
    const documentId = data?.document?.document_id
    if (typeof documentId !== 'string' || documentId === '') {
      throw new FeishuError('创建云文档成功但未返回 document_id。')
    }
    return { documentId, url: `${this.webBase}/docx/${documentId}` }
  }

  /** markdown → 块（first_level_block_ids + blocks）。 */
  async convertMarkdown(content) {
    const data = await this.request('/open-apis/docx/v1/documents/blocks/convert', {
      method: 'POST',
      body: { content_type: 'markdown', content },
    })
    const blocks = Array.isArray(data?.blocks) ? data.blocks : []
    const firstLevel = Array.isArray(data?.first_level_block_ids) ? data.first_level_block_ids : []
    if (blocks.length === 0) throw new FeishuError('飞书未把 markdown 转换成任何文档块。')
    return { blocks: sanitizeBlocks(blocks), firstLevelBlockIds: firstLevel }
  }

  /** 写入文档块（分批，单批 ≤ 1000 子块）。 */
  async insertBlocks(documentId, { blocks, firstLevelBlockIds }, index = 0) {
    const byId = new Map(blocks.map(block => [block.block_id, block]))

    // 飞书 convert 返回的块 parent_id 恒为空字符串，父子关系只存在于 children。
    const referenced = new Set()
    for (const block of blocks) {
      for (const child of block.children ?? []) referenced.add(child)
    }
    const rootIds = firstLevelBlockIds.length > 0
      ? firstLevelBlockIds
      : blocks.filter(block => !referenced.has(block.block_id)).map(block => block.block_id)

    const subtreeOf = (rootId) => {
      const collected = []
      const queue = [rootId]
      const seen = new Set()
      while (queue.length > 0) {
        const id = queue.shift()
        if (seen.has(id)) continue
        seen.add(id)
        const block = byId.get(id)
        if (block === undefined) continue
        collected.push(block)
        for (const child of block.children ?? []) queue.push(child)
      }
      return collected
    }

    // 一个根节点的整棵子树必须在同一批里，否则 children 会引用到本批不存在的块。
    const batches = []
    let current = []
    let currentCount = 0
    for (const rootId of rootIds) {
      const subtree = subtreeOf(rootId)
      if (currentCount + subtree.length > 900 && current.length > 0) {
        batches.push(current)
        current = []
        currentCount = 0
      }
      current.push({ rootId, subtree })
      currentCount += subtree.length
    }
    if (current.length > 0) batches.push(current)

    let cursor = index
    let inserted = 0
    for (const batch of batches) {
      const children = batch.map(item => item.rootId)
      const descendants = []
      const seen = new Set()
      for (const item of batch) {
        for (const block of item.subtree) {
          if (seen.has(block.block_id)) continue
          seen.add(block.block_id)
          descendants.push(block)
        }
      }
      await this.request(
        `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/descendant`,
        { method: 'POST', body: { children_id: children, index: cursor, descendants } },
      )
      cursor += children.length
      inserted += descendants.length
      await sleep(350) // 每文档 3 次/秒
    }
    return inserted
  }

  /** 创建多维表格应用，返回 app_token 与默认 table_id。 */
  async createBitable({ name, folderToken }) {
    const body = { name }
    if (typeof folderToken === 'string' && folderToken !== '') body.folder_token = folderToken
    const data = await this.request('/open-apis/bitable/v1/apps', { method: 'POST', body })
    const appToken = data?.app?.app_token
    if (typeof appToken !== 'string' || appToken === '') throw new FeishuError('创建多维表格成功但未返回 app_token。')
    let tableId = data?.app?.default_table_id
    if (typeof tableId !== 'string' || tableId === '') {
      const listed = await this.request(`/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`, { query: { page_size: 20 } })
      tableId = listed?.items?.[0]?.table_id
    }
    if (typeof tableId !== 'string' || tableId === '') throw new FeishuError('多维表格中没有可用的数据表。')
    // 接口返回的 url 带租户域名，优先用它。
    const url = typeof data?.app?.url === 'string' && data.app.url !== ''
      ? data.app.url
      : `${this.webBase}/base/${appToken}`
    return { appToken, tableId, url }
  }

  /** 列出数据表字段。 */
  async listFields(appToken, tableId) {
    const data = await this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`,
      { query: { page_size: 100 } },
    )
    return Array.isArray(data?.items) ? data.items : []
  }

  /** 新增字段，返回 field_id。 */
  async createField(appToken, tableId, field) {
    const body = { field_name: field.name, type: field.type }
    if (field.property !== undefined) body.property = field.property
    const data = await this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`,
      { method: 'POST', body },
    )
    return data?.field?.field_id ?? data?.field_id ?? ''
  }

  /** 重命名字段（用于把默认主字段改成「任务」）。 */
  async updateField(appToken, tableId, fieldId, field) {
    const body = { field_name: field.name, type: field.type }
    if (field.property !== undefined) body.property = field.property
    await this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      { method: 'PUT', body },
    )
  }

  /** 列出数据表（v1，带表名，供仪表盘 data_config 使用）。 */
  async listTables(appToken) {
    const data = await this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`,
      { query: { page_size: 100 } },
    )
    return Array.isArray(data?.items) ? data.items : []
  }

  // ---------- Base v3：视图与仪表盘 ----------

  /** 列出视图（v3）。 */
  async listViews(appToken, tableId) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views`,
    )
    return Array.isArray(data?.views) ? data.views : []
  }

  /** 新建视图（v3，支持 calendar / gantt 等 v1 不支持的类型）。 */
  async createView(appToken, tableId, view) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views`,
      { method: 'POST', body: view },
    )
  }

  /**
   * 配置视图的时间轴（日历/甘特图）。
   * 注意：这个子路由只接受 PUT，且 body 用的是**字段名**而非字段 id。
   */
  async setViewTimebar(appToken, tableId, viewId, { startTime, endTime, title }) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/timebar`,
      { method: 'PUT', body: { start_time: startTime, end_time: endTime, title } },
    )
  }

  /** 读取视图的可见字段（有序）。返回字段名数组。 */
  async getVisibleFields(appToken, tableId, viewId) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/visible_fields`,
    )
    return Array.isArray(data) ? data : []
  }

  /**
   * 全量设置视图的可见字段及其顺序（数组顺序即列顺序）。
   * 接口只接受 base v3 的 visible_fields 子路由，且键名是 visible_fields。
   */
  async setVisibleFields(appToken, tableId, viewId, fieldNames) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/visible_fields`,
      { method: 'PUT', body: { visible_fields: fieldNames } },
    )
  }

  /** 设置视图的筛选条件（base v3 filter 子路由，logic + conditions）。 */
  async setViewFilter(appToken, tableId, viewId, filter) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/filter`,
      { method: 'PUT', body: filter },
    )
  }

  /** 设置视图的分组（base v3 group 子路由，kanban/grid/gantt 可用）。 */
  async setViewGroup(appToken, tableId, viewId, groupConfig) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/group`,
      { method: 'PUT', body: { group_config: groupConfig } },
    )
  }

  /** 设置视图的排序（base v3 sort 子路由，数组顺序即优先级）。 */
  async setViewSort(appToken, tableId, viewId, sortConfig) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/sort`,
      { method: 'PUT', body: { sort_config: sortConfig } },
    )
  }

  /** 列出仪表盘（v3）。 */
  async listDashboards(appToken) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/dashboards`,
      { query: { page_size: 100 } },
    )
    return Array.isArray(data?.items) ? data.items : []
  }

  /** 新建仪表盘（v3），返回 dashboard_id。 */
  async createDashboard(appToken, dashboardName) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/dashboards`,
      { method: 'POST', body: { name: dashboardName } },
    )
    const dashboardId = data?.dashboard_id
    if (typeof dashboardId !== 'string' || dashboardId === '') {
      throw new FeishuError('创建仪表盘成功但未返回 dashboard_id。')
    }
    return dashboardId
  }

  /** 列出仪表盘内的组件。 */
  async listDashboardBlocks(appToken, dashboardId) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/dashboards/${encodeURIComponent(dashboardId)}/blocks`,
      { query: { page_size: 100 } },
    )
    return Array.isArray(data?.items) ? data.items : []
  }

  /** 新建仪表盘组件（图表/文本等）。 */
  async createDashboardBlock(appToken, dashboardId, block) {
    const data = await this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/dashboards/${encodeURIComponent(dashboardId)}/blocks`,
      { method: 'POST', body: block },
    )
    return data
  }

  /**
   * 覆盖设置单选字段的选项配色（v3 语义化 hue/lightness）。
   *
   * 需要 base:field:update 权限。v3 更新会按选项名匹配，**保留原选项 id**，
   * 因此已有记录的值不会丢失。
   */
  async updateSelectFieldColors(appToken, tableId, fieldId, { name, multiple = false, options }) {
    return this.request(
      `/open-apis/base/v3/bases/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      { method: 'PUT', body: { type: 'select', name, multiple, options } },
    )
  }

  /** 列文件夹内容。 */
  async listFolderFiles(folderToken) {
    const data = await this.request('/open-apis/drive/v1/files', {
      query: { folder_token: folderToken, page_size: 200 },
    })
    return Array.isArray(data?.files) ? data.files : []
  }

  /** 重命名多维表格（改名走 bitable v1 的 PUT，drive 的 PATCH 会报 99992402）。 */
  async renameBitable(appToken, name) {
    return this.request(`/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}`, {
      method: 'PUT',
      body: { name },
    })
  }

  /** 以应用机器人身份向群聊发送一条文本消息。 */
  async sendChatText(chatId, text) {
    return this.request('/open-apis/im/v1/messages', {
      method: 'POST',
      query: { receive_id_type: 'chat_id' },
      body: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    })
  }

  /** 更新单条记录（用于回写任务状态）。 */
  async updateRecord(appToken, tableId, recordId, fields) {
    return this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      { method: 'PUT', body: { fields } },
    )
  }

  /** 删除字段（用于清理默认表自带的占位列）。 */
  async deleteField(appToken, tableId, fieldId) {
    await this.request(
      `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      { method: 'DELETE' },
    )
  }

  /** 批量新增记录（单批 ≤ 500）。 */
  async batchCreateRecords(appToken, tableId, records) {
    let created = 0
    for (let offset = 0; offset < records.length; offset += 500) {
      const slice = records.slice(offset, offset + 500)
      await this.request(
        `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_create`,
        { method: 'POST', body: { records: slice.map(fields => ({ fields })) } },
      )
      created += slice.length
      await sleep(250)
    }
    return created
  }

  /** 检索全部记录（分页拉取）。 */
  async searchRecords(appToken, tableId) {
    const items = []
    let pageToken = ''
    for (let page = 0; page < 100; page += 1) {
      const data = await this.request(
        `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/search`,
        {
          method: 'POST',
          query: { page_size: 500, ...(pageToken === '' ? {} : { page_token: pageToken }) },
          body: {},
        },
      )
      for (const item of data?.items ?? []) items.push(item)
      if (data?.has_more !== true || typeof data?.page_token !== 'string' || data.page_token === '') break
      pageToken = data.page_token
    }
    return items
  }

  /** 批量删除记录（单批 ≤ 500）。 */
  async batchDeleteRecords(appToken, tableId, recordIds) {
    let deleted = 0
    for (let offset = 0; offset < recordIds.length; offset += 500) {
      const slice = recordIds.slice(offset, offset + 500)
      await this.request(
        `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_delete`,
        { method: 'POST', body: { records: slice } },
      )
      deleted += slice.length
      await sleep(200)
    }
    return deleted
  }
}

/**
 * 清洗 convert 返回的块，只保留 descendant 接口接受的字段。
 *
 * 深度剥离的只读字段：
 *  - merge_info：表格块里是嵌套数组（table.property.merge_info），必须整棵删
 *  - comment_ids / create_user_id
 *  - parent_id：convert 恒返回空字符串，且服务端不接受
 *  - table.cells：只读；单元格顺序已由 children 表达
 *
 * 保留 children 与 block_id —— 父子关系完全依赖它们。
 */
function sanitizeBlocks(blocks) {
  const drop = new Set(['merge_info', 'comment_ids', 'create_user_id', 'parent_id'])
  const clean = (value) => {
    if (Array.isArray(value)) return value.map(item => clean(item))
    if (value !== null && typeof value === 'object') {
      const output = {}
      for (const [key, childValue] of Object.entries(value)) {
        if (drop.has(key)) continue
        output[key] = clean(childValue)
      }
      return output
    }
    return value
  }
  return blocks.map((block) => {
    const cleaned = clean(block)
    if (cleaned.table !== undefined) delete cleaned.table.cells
    return cleaned
  })
}
