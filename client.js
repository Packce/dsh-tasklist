/**
 * dsh-tasklist —— 客户端页面（Web）。
 *
 * 主区域整页：注册在 `main` 插槽的 key `tasklist` 上；侧边栏入口注册在
 * `sidebar.panellist`（id 必须与 main 的 key 一致，点击由 ui-sidebar 自动 selectPanel）。
 * 数据来自宿主路由 GET /tasklist/api/tasks；勾选状态走 POST /tasklist/api/status 回写飞书。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tasklist',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React
    /** apply 里拿到的客户端 ctx，供组件调用 uiWorkspace。 */
    let hostCtx = null
    /** 可选注入的 remote 服务；未就绪时为 null。 */
    let remoteService = null

    const API = '/tasklist/api'
    const STATUS = ['未开始', '进行中', '已完成']
    const STATUS_COLOR = {
      未开始: 'var(--dsw-alias-text-secondary, #8a8f98)',
      进行中: 'var(--dsw-alias-warning, #d98324)',
      已完成: 'var(--dsw-alias-success, #2ea44f)',
    }

    const css = {
      head: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.1))' },
      tab: (on) => ({
        padding: '4px 12px', cursor: 'pointer', borderRadius: 999, border: '1px solid transparent',
        background: on ? 'var(--dsw-alias-bg-accent-weak, rgba(47,111,237,.18))' : 'transparent',
        color: on ? 'var(--dsw-alias-text-accent, #7aa2ff)' : 'inherit', fontWeight: on ? 600 : 400,
      }),
      body: { flex: 1, overflow: 'auto', padding: 12 },
      list: { marginBottom: 16 },
      listHead: { fontWeight: 600, margin: '4px 0 8px', opacity: 0.9 },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8, background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))', marginBottom: 6 },
      pill: (s) => ({ flex: '0 0 auto', padding: '1px 8px', borderRadius: 999, fontSize: 12, cursor: 'pointer', border: '1px solid currentColor', color: STATUS_COLOR[s] }),
      meta: { opacity: 0.6, fontSize: 12, whiteSpace: 'nowrap' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6 },
      cell: {
        minHeight: 86, padding: 8, borderRadius: 10,
        background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))',
        border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.08))',
        display: 'flex', flexDirection: 'column', gap: 4,
      },
      cellToday: {
        borderColor: 'var(--dsw-alias-text-accent, #7aa2ff)',
        background: 'var(--dsw-alias-bg-accent-weak, rgba(47,111,237,.14))',
      },
      dow: { textAlign: 'center', fontSize: 12, opacity: 0.6, paddingBottom: 4 },
      chip: { fontSize: 11.5, padding: '2px 6px', borderRadius: 6, background: 'var(--dsw-alias-bg-accent-weak, rgba(47,111,237,.22))', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      err: { color: 'var(--dsw-alias-danger, #e5534b)', padding: 8 },
      backdrop: {
        position: 'fixed', inset: 0, zIndex: 100, pointerEvents: 'auto',
        background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
      modal: {
        width: 'min(620px, calc(100vw - 48px))', maxHeight: 'min(70vh, 640px)', overflow: 'auto',
        background: 'var(--dsw-alias-bg-elevated, #1b1d22)',
        color: 'var(--dsw-alias-text-primary, #e8eaed)',
        border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))',
        borderRadius: 14, padding: 18, boxShadow: '0 18px 48px rgba(0,0,0,.45)',
        font: '13px/1.6 var(--dsw-font-ui, system-ui, sans-serif)',
      },
      detailRow: { display: 'flex', gap: 10, padding: '5px 0', borderBottom: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.07))' },
      detailLabel: { flex: '0 0 72px', opacity: 0.6 },
      detailValue: { flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      page: {
        flex: 1, minHeight: 0, overflow: 'auto', padding: 16,
        display: 'flex', flexDirection: 'column',
        color: 'var(--dsw-alias-text-primary, #e8eaed)',
        font: '13px/1.5 var(--dsw-font-ui, system-ui, sans-serif)',
      },
    }

    const fmtDay = (ms) => {
      const d = new Date(ms)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    const fmtTime = (ms) => {
      const d = new Date(ms)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }

    /** 取 remote.credentials，拿不到返回 undefined（不抛错，避免整个面板崩掉）。 */
    function remoteCredentials(ctx) {
      const candidates = [
        () => remoteService?.credentials,
        () => ctx?.get?.('remote')?.credentials,
        () => ctx?.remote?.credentials,
      ]
      for (const read of candidates) {
        try {
          const hit = read()
          if (hit) return hit
        } catch { /* 未注入 remote 会抛，继续下一个候选 */ }
      }
      return undefined
    }

    function TasklistPage(props) {
      const [tab, setTab] = useState('list')
      const [calView, setCalView] = useState('month')
      const [weekOffset, setWeekOffset] = useState(0)
      const [dayOffset, setDayOffset] = useState(0)
      const [decisions, setDecisions] = useState({})
      const [strategy, setStrategy] = useState('nextday')
      const [note2, setNote2] = useState('')
      const [stats, setStats] = useState(null)
      const [modelState, setModelState] = useState({ loaded: false, models: [], selected: null, open: false })
      const [detail, setDetail] = useState(null)
      const [settings, setSettings] = useState({ open: false, appId: '', appSecret: '', folderToken: '', webBase: '', notifyTime: '22:00', chatId: '', info: null, message: '' })
      const todayKey = fmtDay(Date.now())

      const openSettings = useCallback(async () => {
        setSettings((prev) => ({ ...prev, open: !prev.open, message: '' }))
        try {
          const response = await fetch(`${API}/credentials`)
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '读取凭据失败')
          let notify = { time: '22:00', chatId: '' }
          try {
            const nres = await fetch(`${API}/notify-config`)
            const npayload = await nres.json()
            if (npayload.ok === true) notify = { time: npayload.time, chatId: npayload.chatId }
          } catch { /* 提醒配置读取失败不影响凭据设置 */ }
          setSettings((prev) => ({ ...prev, info: payload.info ?? null, notifyTime: notify.time, chatId: notify.chatId }))
        } catch (error) {
          setSettings((prev) => ({ ...prev, message: error.message ?? String(error) }))
        }
      }, [])

      const saveSettings = useCallback(async () => {
        try {
          const response = await fetch(`${API}/credentials`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              appId: settings.appId,
              appSecret: settings.appSecret,
              folderToken: settings.folderToken,
              webBase: settings.webBase,
            }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '保存凭据失败')
          const nres = await fetch(`${API}/notify-config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ time: settings.notifyTime, chatId: settings.chatId }),
          })
          const npayload = await nres.json()
          if (npayload.ok !== true) throw new Error(npayload.error ?? '保存提醒设置失败')
          setSettings((prev) => ({ ...prev, open: false, appSecret: '', message: '已保存' }))
          setState((prev) => ({ ...prev, note: '飞书凭据已保存' }))
        } catch (error) {
          setSettings((prev) => ({ ...prev, message: error.message ?? String(error) }))
        }
      }, [settings])
      const [state, setState] = useState({ status: 'idle', tasks: [], error: '' })

      const load = useCallback(async () => {
        setState((prev) => ({ ...prev, status: 'loading', error: '' }))
        try {
          const response = await fetch(`${API}/tasks`)
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '读取失败')
          setState({ status: 'ready', tasks: payload.tasks ?? [], error: '' })
        } catch (error) {
          setState((prev) => ({ ...prev, status: 'error', error: error.message ?? String(error) }))
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const setStatus = useCallback(async (task) => {
        const next = STATUS[(STATUS.indexOf(task.status) + 1) % STATUS.length]
        // 先乐观更新，失败再回滚
        setState((prev) => ({
          ...prev,
          tasks: prev.tasks.map((item) => (item.recordId === task.recordId ? { ...item, status: next } : item)),
        }))
        try {
          const response = await fetch(`${API}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recordId: task.recordId, status: next }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '回写失败')
        } catch (error) {
          setState((prev) => ({
            ...prev,
            error: error.message ?? String(error),
            tasks: prev.tasks.map((item) => (item.recordId === task.recordId ? { ...item, status: task.status } : item)),
          }))
        }
      }, [])

      const workspaces = props?.useWorkspaces ? props.useWorkspaces((s) => s.items ?? []) : []

      const review = useCallback(async (task) => {
        setState((prev) => ({ ...prev, error: '', note: '' }))
        try {
          const ui = hostCtx?.get?.('uiWorkspace')
          // 选一个工作区：优先最近更新的那个
          const pick = [...workspaces].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
          let sessionId = ''
          if (ui?.connectWorkspace && pick !== undefined) {
            sessionId = await ui.connectWorkspace(pick.workspaceId)
          }
          const response = await fetch(`${API}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recordId: task.recordId, sessionId }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '复习启动失败')
          // SessionTarget 是「裸 SessionId 字符串」或 SubagentAddress 对象；
          // 传 { sessionId } 会被当成地址对象解析出 undefined，静默落到空白会话。
          let navigated = false
          if (ui?.openSession && payload.sessionId) {
            try {
              ui.openSession(payload.sessionId)
              navigated = true
            } catch { /* 导航失败不阻断，消息已投递 */ }
          }
          setState((prev) => ({
            ...prev,
            note: navigated
              ? `${payload.code} 的复习已发送到「${payload.list}」的专属会话${payload.reused === true ? '（复用已有会话）' : ''}`
              : `${payload.code} 的复习已发送，但自动跳转失败；请在左侧会话列表打开 ${payload.sessionId}`,
          }))
        } catch (error) {
          setState((prev) => ({ ...prev, error: error.message ?? String(error) }))
        }
      }, [workspaces])

      const week = useMemo(() => {
        const dated = state.tasks.filter((task) => task.date !== null)
        const baseMs = dated.length > 0 ? dated[0].date : Date.now()
        const base = new Date(baseMs)
        const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate())
        monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
        const start = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + weekOffset * 7)
        const days = []
        for (let i = 0; i < 7; i += 1) {
          const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
          days.push({
            key: fmtDay(day.getTime()),
            day,
            items: dated
              .filter((task) => fmtDay(task.date) === fmtDay(day.getTime()))
              .sort((a, b) => (a.startAt ?? 0) - (b.startAt ?? 0)),
          })
        }
        const end = new Date(start.getTime() + 6 * 86_400_000)
        return {
          days,
          label: `${fmtDay(start.getTime())} ~ ${fmtDay(end.getTime()).slice(5)}`,
        }
      }, [state.tasks, weekOffset])

      const toggleModels = useCallback(async () => {
        setModelState((prev) => ({ ...prev, open: !prev.open }))
        try {
          const response = await fetch(`${API}/models`)
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '读取模型失败')
          setModelState((prev) => ({ ...prev, loaded: true, models: payload.models ?? [], selected: payload.selected ?? null }))
        } catch (error) {
          setState((prev) => ({ ...prev, error: error.message ?? String(error) }))
        }
      }, [])

      const pickModel = useCallback(async (model) => {
        try {
          const response = await fetch(`${API}/model`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: model.provider, model: model.id }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '保存模型失败')
          setModelState((prev) => ({ ...prev, selected: { provider: model.provider, model: model.id }, open: false }))
          setState((prev) => ({ ...prev, note: `复习模型已切换为 ${model.name}` }))
        } catch (error) {
          setState((prev) => ({ ...prev, error: error.message ?? String(error) }))
        }
      }, [])

      const byList = useMemo(() => {
        const map = new Map()
        for (const task of state.tasks) {
          const key = task.list || '（未归属清单）'
          if (!map.has(key)) map.set(key, [])
          map.get(key).push(task)
        }
        return [...map.entries()]
      }, [state.tasks])

      const month = useMemo(() => {
        const dated = state.tasks.filter((task) => task.date !== null)
        const base = dated.length > 0 ? new Date(dated[0].date) : new Date()
        const first = new Date(base.getFullYear(), base.getMonth(), 1)
        const start = new Date(first)
        start.setDate(1 - ((first.getDay() + 6) % 7)) // 周一为一周起点
        const cells = []
        for (let i = 0; i < 42; i += 1) {
          const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
          cells.push({ key: fmtDay(day.getTime()), day, items: dated.filter((task) => fmtDay(task.date) === fmtDay(day.getTime())) })
        }
        return { label: `${first.getFullYear()} 年 ${first.getMonth() + 1} 月`, cells }
      }, [state.tasks])

      const day = useMemo(() => {
        const dated = state.tasks.filter((task) => task.date !== null)
        const baseMs = dated.length > 0 ? dated[0].date : Date.now()
        const base = new Date(baseMs)
        const target = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset)
        return {
          key: fmtDay(target.getTime()),
          day: target,
          items: dated
            .filter((task) => fmtDay(task.date) === fmtDay(target.getTime()))
            .sort((a, b) => (a.startAt ?? 0) - (b.startAt ?? 0)),
        }
      }, [state.tasks, dayOffset])

      const progress = useMemo(() => {
        const now = new Date()
        const pad = (n) => String(n).padStart(2, '0')
        const ymdOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        const todayStr = ymdOf(now)
        const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
        const weekYMDs = new Set(Array.from({ length: 7 }, (_, i) => ymdOf(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i))))
        const monthPrefix = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-`
        const dayOf = (task) => (task.originalDate !== '' && task.originalDate !== undefined
          ? task.originalDate
          : (task.date === null ? '' : fmtDay(task.date)))
        const effective = state.tasks.map((task) => ({ task, ymd: dayOf(task) }))
        const ratio = (match) => {
          const items = effective.filter(({ ymd }) => match(ymd))
          if (items.length === 0) return null
          const done = items.filter(({ task }) => task.status === '已完成').length
          return { total: items.length, done, pct: Math.round((done / items.length) * 100) }
        }
        const counts = { 未开始: 0, 进行中: 0, 已完成: 0 }
        for (const task of state.tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
        return {
          counts,
          total: state.tasks.length,
          day: ratio((ymd) => ymd === todayStr),
          week: ratio((ymd) => weekYMDs.has(ymd)),
          month: ratio((ymd) => ymd.startsWith(monthPrefix)),
        }
      }, [state.tasks])

      const showReview = (task) => task.knowledge !== '' || task.selfTest !== ''

      const renderProgress = () => {
        const ringColors = { 未开始: '#8a8f98', 进行中: '#f0a020', 已完成: '#2ea44f' }
        const R = 64
        const C = 2 * Math.PI * R
        let offset = 0
        const segments = Object.entries(progress.counts).map(([label, count]) => {
          const frac = progress.total > 0 ? count / progress.total : 0
          const len = frac * C
          const seg = { label, count, frac, len, offset }
          offset += len
          return seg
        })
        const bigs = [
          ['本日完成比例', progress.day, '#2ea44f'],
          ['本周完成比例', progress.week, '#4dabf7'],
          ['本月完成比例', progress.month, '#b197fc'],
        ]
        return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 28, alignItems: 'center', padding: '8px 4px' } },
          h('div', { style: { position: 'relative', width: 176, height: 176, flex: '0 0 auto' } },
            h('svg', { width: 176, height: 176, viewBox: '0 0 176 176' },
              h('circle', { cx: 88, cy: 88, r: R, fill: 'none', stroke: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.08))', strokeWidth: 20 }),
              progress.total > 0 && segments.map((seg) => h('circle', {
                key: seg.label,
                cx: 88, cy: 88, r: R, fill: 'none',
                stroke: ringColors[seg.label] ?? '#7aa2ff',
                strokeWidth: 20,
                strokeDasharray: `${Math.max(seg.len - 2, 0)} ${C}`,
                strokeDashoffset: -seg.offset,
                transform: 'rotate(-90 88 88)',
              })),
            ),
            h('div', { style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' } },
              h('strong', { style: { fontSize: 30, lineHeight: 1.1 } }, progress.total > 0 ? `${Math.round((progress.counts['已完成'] / progress.total) * 100)}%` : '—'),
              h('span', { style: { fontSize: 11, opacity: 0.65 } }, '已完成'),
            ),
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 130 } },
            ...Object.entries(ringColors).map(([label, color]) => h('div', { key: label, style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { width: 10, height: 10, borderRadius: 5, background: color, flex: '0 0 auto' } }),
              h('span', { style: { flex: 1 } }, label),
              h('strong', { style: { fontSize: 15 } }, String(progress.counts[label] ?? 0)),
            )),
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minWidth: 260 } },
            ...bigs.map(([label, data, color]) => h('div', { key: label, style: { display: 'flex', alignItems: 'baseline', gap: 12 } },
              h('span', { style: { fontSize: 13, opacity: 0.75, width: 120 } }, label),
              h('strong', { style: { fontSize: 44, lineHeight: 1.05, color, fontWeight: 700 } }, data === null ? '—' : `${data.pct}%`),
              h('span', { style: { fontSize: 12, opacity: 0.55 } }, data === null ? '该时段无任务' : `${data.done}/${data.total} 项已完成`),
            )),
          ),
        )
      }

      const todays = state.tasks.filter((task) => {
        const ymd = task.originalDate !== '' && task.originalDate !== undefined
          ? task.originalDate
          : (task.date === null ? '' : fmtDay(task.date))
        return ymd === todayKey
      })
      const decisionOf = (task) => decisions[task.recordId] ?? { completed: task.status === '已完成', reason: '' }
      const setDecision = (task, patch) => setDecisions((prev) => {
        const cur = prev[task.recordId] ?? { completed: task.status === '已完成', reason: '' }
        return { ...prev, [task.recordId]: { ...cur, ...patch } }
      })

      const doCheckin = async () => {
        setNote2('')
        try {
          const items = todays.map((task) => {
            const d = decisionOf(task)
            return { recordId: task.recordId, completed: d.completed, reason: d.reason }
          })
          const response = await fetch(`${API}/checkin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, strategy }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '提交失败')
          setNote2(`已记录 ${payload.recorded} 项未完成，顺延 ${payload.moved} 项任务`)
          setDecisions({})
          await load()
        } catch (error) {
          setNote2(error.message ?? String(error))
        }
      }

      const doNotify = async () => {
        setNote2('')
        try {
          const response = await fetch(`${API}/notify`, { method: 'POST' })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '发送失败')
          setNote2('提醒已发送到群聊')
        } catch (error) {
          setNote2(error.message ?? String(error))
        }
      }

      const doStats = async () => {
        setNote2('')
        try {
          const response = await fetch(`${API}/stats`)
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '读取失败')
          setStats(payload.stats)
        } catch (error) {
          setNote2(error.message ?? String(error))
        }
      }

      const renderCheckin = () => {
        const btn = { padding: '4px 12px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.2))', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 }
        const pending = todays.filter((task) => !decisionOf(task).completed)
        return h('div', { style: { marginTop: 18, display: 'flex', flexDirection: 'column', gap: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h('strong', null, `今日完成情况（${todays.length}）`),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: btn, onClick: () => void doNotify() }, '立即发送提醒'),
            h('button', { type: 'button', style: btn, onClick: () => void doStats() }, '查看拖延统计'),
          ),
          todays.length === 0 ? h('div', { style: { opacity: 0.6 } }, '今天没有任务') : null,
          ...todays.map((task) => {
            const d = decisionOf(task)
            return h('div', { key: task.recordId, style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px', borderRadius: 8, background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                h('span', { style: css.meta }, task.code),
                h('span', { style: { flex: 1 } }, task.title),
                h('span', {
                  style: css.pill(d.completed ? '已完成' : '未开始'),
                  title: '点击切换 完成 / 未完成',
                  onClick: () => setDecision(task, { completed: !d.completed }),
                }, d.completed ? '已完成' : '未完成'),
              ),
              d.completed ? null : h('input', {
                type: 'text',
                placeholder: '未完成的原因（例如：时间不够 / 太难）',
                value: d.reason,
                onChange: (event) => setDecision(task, { reason: event.target.value }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))', background: 'transparent', color: 'inherit' },
              }),
            )
          }),
          pending.length === 0
            ? null
            : h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
                  h('input', { type: 'radio', checked: strategy === 'nextday', onChange: () => setStrategy('nextday') }),
                  '把今日未完成的顺延到下一天',
                ),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
                  h('input', { type: 'radio', checked: strategy === 'postpone', onChange: () => setStrategy('postpone') }),
                  '把后续所有任务整体延后一天',
                ),
                h('span', { style: { flex: 1 } }),
                h('button', { type: 'button', style: { ...btn, fontWeight: 600 }, onClick: () => void doCheckin() }, '提交'),
              ),
          note2 !== '' ? h('div', { style: { opacity: 0.75 } }, note2) : null,
          stats === null ? null : h('div', { style: { marginTop: 6, padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))' } },
            h('div', { style: { fontWeight: 600 } }, `拖延统计：共 ${stats.total} 次`),
            ...stats.topReasons.map(([reason, count]) => h('div', { key: reason, style: { fontSize: 12 } }, `· ${reason}：${count} 次`)),
            ...stats.suggestions.map((s) => h('div', { key: s, style: { fontSize: 12, opacity: 0.85, marginTop: 4 } }, `建议：${s}`)),
          ),
        )
      }

      return h('div', { style: css.page },
        h('div', { style: css.head },
          h('strong', { style: { marginRight: 4 } }, '任务清单'),
          h('span', { style: css.tab(tab === 'list'), onClick: () => setTab('list') }, '清单'),
          h('span', { style: css.tab(tab === 'cal'), onClick: () => setTab('cal') }, '日历'),
          h('span', { style: css.tab(tab === 'progress'), onClick: () => setTab('progress') }, '完成进度'),
          h('span', { style: { flex: 1 } }),
          h('span', {
            style: { ...css.tab(false), opacity: 0.9 },
            title: '选择点击「复习」时使用的大模型',
            onClick: () => void toggleModels(),
          }, `复习模型：${modelState.selected === null
            ? '默认'
            : (modelState.models.find((m) => m.provider === modelState.selected.provider && m.id === modelState.selected.model)?.name ?? modelState.selected.model)}`),
          h('span', { style: { ...css.tab(false), opacity: 0.8 }, onClick: () => void load() }, '刷新'),
          h('span', { style: { ...css.tab(false), opacity: 0.8 }, onClick: () => void openSettings() }, '设置'),
        ),
        h('div', { style: css.body },
          modelState.open
            ? h('div', { style: { border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))', borderRadius: 8, padding: 6, marginBottom: 8, maxHeight: 180, overflow: 'auto' } },
                modelState.models.length === 0
                  ? h('div', { style: { opacity: 0.6, padding: 6 } }, modelState.loaded ? '没有可用模型' : '加载中…')
                  : modelState.models.map((m) => h('div', {
                      key: `${m.provider}:${m.id}`,
                      style: { padding: '4px 8px', borderRadius: 6, cursor: 'pointer', opacity: modelState.selected?.provider === m.provider && modelState.selected?.model === m.id ? 1 : 0.85 },
                      onClick: () => void pickModel(m),
                    }, `${m.providerName} · ${m.name}`)),
              )
            : null,
          state.error !== '' ? h('div', { style: css.err }, state.error) : null,
          state.note !== '' ? h('div', { style: { padding: '4px 8px', opacity: 0.75 } }, state.note) : null,
          state.status === 'loading' ? h('div', { style: { opacity: 0.6 } }, '读取中…') : null,
          state.status === 'ready' && state.tasks.length === 0
            ? h('div', { style: { opacity: 0.6 } }, '暂无任务，先在 DSH 里发布一份任务清单。')
            : null,

          tab === 'list'
            ? byList.map(([list, tasks]) => h('div', { key: list, style: css.list },
                h('div', { style: css.listHead }, `${list}（${tasks.length}）`),
                tasks.map((task) => h('div', {
                  key: task.recordId,
                  style: { ...css.row, cursor: 'pointer' },
                  onClick: () => setDetail(task),
                },
                  h('span', { style: css.pill(task.status), title: '点击切换状态', onClick: (event) => { event.stopPropagation(); void setStatus(task) } }, task.status),
                  h('span', { style: { flex: '0 0 auto', opacity: 0.55 } }, task.code),
                  h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title),
                  task.contentRange !== '' && task.contentRange !== undefined
                    ? h('span', { style: { ...css.meta, flex: '0 0 auto', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis' }, title: task.contentRange }, task.contentRange)
                    : null,
                  h('span', { style: css.meta }, task.startAt === null ? '' : `${fmtDay(task.startAt).slice(5)} ${fmtTime(task.startAt)}`),
                  h('span', { style: css.meta }, `${task.minutes} 分钟`),
                  task.knowledge !== '' || task.selfTest !== ''
                    ? h('span', { style: { ...css.pill('进行中'), flex: '0 0 auto' }, title: '和模型开始复习这一节', onClick: (event) => { event.stopPropagation(); void review(task) } }, '复习')
                    : null,
                )),
              ))
            : tab === 'progress'
              ? h('div', null,
                  h('div', { style: { fontWeight: 600, marginBottom: 10 } }, '完成进度'),
                  renderProgress(),
                  renderCheckin(),
                )
              : h('div', null,
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
                  h('span', { style: css.tab(calView === 'month'), onClick: () => setCalView('month') }, '月'),
                  h('span', { style: css.tab(calView === 'week'), onClick: () => setCalView('week') }, '周'),
                  h('span', { style: css.tab(calView === 'day'), onClick: () => setCalView('day') }, '日'),
                  h('span', { style: { flex: 1 } }),
                  calView === 'month'
                    ? h('span', { style: { fontWeight: 600 } }, month.label)
                    : calView === 'week'
                      ? h('span', null,
                          h('span', { style: css.tab(false), onClick: () => setWeekOffset((w) => w - 1) }, '← 上一周'),
                          h('span', { style: { fontWeight: 600, margin: '0 8px' } }, week.label),
                          h('span', { style: css.tab(false), onClick: () => setWeekOffset((w) => w + 1) }, '下一周 →'),
                        )
                      : h('span', null,
                          h('span', { style: css.tab(false), onClick: () => setDayOffset((d) => d - 1) }, '← 前一天'),
                          h('span', { style: { fontWeight: 600, margin: '0 8px' } }, day.key),
                          h('span', { style: css.tab(false), onClick: () => setDayOffset((d) => d + 1) }, '后一天 →'),
                        ),
                ),
                calView === 'month'
                  ? h('div', { style: css.grid },
                      ['一', '二', '三', '四', '五', '六', '日'].map((d) => h('div', { key: d, style: css.dow }, d)),
                      month.cells.map((cell) => h('div', { key: cell.key, style: cell.key === todayKey ? { ...css.cell, ...css.cellToday } : css.cell },
                        h('span', { style: { fontSize: 11, opacity: 0.55 } }, cell.day.getDate()),
                        cell.items.map((task) => h('div', { key: task.recordId, style: { display: 'flex', alignItems: 'center', gap: 4 } },
                          h('span', { style: { ...css.chip, flex: 1, cursor: 'pointer' }, title: task.title, onClick: () => setDetail(task) }, task.title),
                          showReview(task)
                            ? h('span', { style: { ...css.pill('进行中'), fontSize: 11 }, onClick: (event) => { event.stopPropagation(); void review(task) } }, '复习')
                            : null,
                        )),
                      )),
                    )
                  : calView === 'week'
                    ? h('div', { style: css.grid },
                        week.days.map((cell) => h('div', { key: cell.key, style: cell.key === todayKey ? { ...css.cell, ...css.cellToday } : css.cell },
                          h('span', { style: { fontSize: 11, opacity: 0.55 } }, `${cell.day.getMonth() + 1}/${cell.day.getDate()}`),
                          cell.items.map((task) => h('div', { key: task.recordId, style: { display: 'flex', alignItems: 'center', gap: 4 } },
                            h('span', { style: { ...css.chip, flex: 1, cursor: 'pointer' }, title: task.title, onClick: () => setDetail(task) }, task.startAt === null ? task.title : `${fmtTime(task.startAt)} ${task.title}`),
                            showReview(task)
                              ? h('span', { style: { ...css.pill('进行中'), fontSize: 11 }, onClick: (event) => { event.stopPropagation(); void review(task) } }, '复习')
                              : null,
                          )),
                        )),
                      )
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                        day.items.length === 0
                          ? h('div', { style: { opacity: 0.6 } }, '这一天没有任务')
                          : day.items.map((task) => h('div', { key: task.recordId, style: { ...css.row, cursor: 'pointer' }, onClick: () => setDetail(task) },
                              h('span', { style: css.meta }, task.startAt === null ? '' : `${fmtTime(task.startAt)}-${task.endAt === null ? '' : fmtTime(task.endAt)}`),
                              h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title),
                              h('span', { style: css.meta }, `${task.minutes} 分钟`),
                              showReview(task)
                                ? h('span', { style: { ...css.pill('进行中'), flex: '0 0 auto' }, onClick: (event) => { event.stopPropagation(); void review(task) } }, '复习')
                                : null,
                            )),
                      ),
              ),
        ),
        settings.open ? h('div', {
          style: css.backdrop,
          onClick: () => setSettings((prev) => ({ ...prev, open: false })),
        },
          h('div', { style: css.modal, onClick: (event) => event.stopPropagation() },
            h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 10 } },
              h('strong', { style: { flex: 1, fontSize: 15 } }, '飞书凭据设置'),
              h('span', { style: css.tab(false), onClick: () => setSettings((prev) => ({ ...prev, open: false })) }, '关闭'),
            ),
            ...[
              ['appId', 'App ID', 'cli_xxxxx', false],
              ['appSecret', 'App Secret', settings.info?.FEISHU_APP_SECRET?.configured ? '已配置（不回显），输入新值可覆盖' : '未配置', true],
              ['folderToken', '目标文件夹 Token', 'xxxxxxxx', false],
              ['webBase', '控制台域名（可选）', 'https://xxx.feishu.cn', false],
              ['notifyTime', '每日提醒时间（HH:MM）', '22:00', false],
              ['chatId', '提醒接收群 Chat ID（可选，留空则不发提醒）', 'oc_xxxx', false],
            ].map(([field, label, placeholder, secret]) => h('div', { key: field, style: { marginBottom: 10 } },
              h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 4 } }, label),
              h('input', {
                type: secret ? 'password' : 'text',
                value: settings[field],
                placeholder,
                autoComplete: 'off',
                style: { width: '100%', padding: '6px 8px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.15))', background: 'transparent', color: 'inherit' },
                onChange: (event) => setSettings((prev) => ({ ...prev, [field]: event.target.value })),
              }),
            )),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 } },
              h('button', { style: { ...css.tab(false), border: '1px solid currentColor' }, onClick: () => void saveSettings() }, '保存'),
              settings.message !== '' ? h('span', { style: { opacity: 0.7 } }, settings.message) : null,
            ),
          ),
        ) : null,
        detail === null ? null : h('div', {
          style: css.backdrop,
          onClick: () => setDetail(null),
        },
          h('div', { style: css.modal, onClick: (event) => event.stopPropagation() },
            h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 10 } },
              h('strong', { style: { flex: 1, fontSize: 15 } }, detail.title),
              h('span', { style: css.tab(false), onClick: () => setDetail(null) }, '关闭'),
            ),
            h('div', { style: { opacity: 0.65, marginBottom: 8 } }, `${detail.code} · ${detail.list}`),
            ...[
              ['状态', detail.status],
              ['优先级', detail.priority],
              ['耗时', `${detail.minutes} 分钟`],
              ['计划时间', detail.startAt === null ? '待排期' : `${fmtDay(detail.startAt)} ${fmtTime(detail.startAt)}${detail.endAt === null ? '' : `-${fmtTime(detail.endAt)}`}`],
              ['内容范围', detail.contentRange],
              ['完成标志', detail.goal],
              ['依赖', detail.dependsOn],
              ['知识点', detail.knowledge],
              ['自测题', detail.selfTest],
              ['执行步骤', detail.steps],
              ['复习节点', detail.review],
              ['交付物', detail.deliverable],
              ['验收标准', detail.acceptance],
              ['风险', detail.risks],
            ].filter(([, value]) => value !== '' && value !== undefined && value !== null)
              .map(([label, value]) => h('div', { key: label, style: css.detailRow },
                h('span', { style: css.detailLabel }, label),
                h('span', { style: css.detailValue }, value),
              )),
          ),
        ),
      )
    }

    /** 侧边栏入口图标：owner props = { size, active }。 */
    function TasklistIcon({ size }) {
      return h('span', {
        'aria-hidden': true,
        style: {
          width: size, height: size, display: 'inline-flex',
          alignItems: 'center', justifyContent: 'center',
          fontSize: size * 0.9, lineHeight: 1,
        },
      }, '☑')
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        hostCtx = ctx
        // 可选注入 remote：拿不到也不影响主页面加载
        try {
          ctx.inject(['remote'], (scoped) => {
            remoteService = scoped.remote
            return () => { remoteService = null }
          })
        } catch { /* 该组合没有 remote 服务时忽略 */ }
        // 主区域整页：main 是 keyed，key 可自由新增（conversation 保留）
        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: 'tasklist' },
          TasklistPage,
        ))
        // 侧边栏入口：id 必须与 main 的 key 一致，点击由 ui-sidebar 自动 selectPanel
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: 'tasklist', order: 40, label: '任务清单' },
          TasklistIcon,
        ))
      },
    }
  },
})
