/**
 * dsh-tasklist —— 客户端页面（Web）。
 *
 * 主区域整页：注册在 `main` 插槽的 key `tasklist` 上；侧边栏入口注册在
 * `sidebar.panellist`（id 必须与 main 的 key 一致，点击由 ui-sidebar 自动 selectPanel）。
 * 数据来自宿主路由 GET /tasklist/api/tasks；状态、象限、一句话录入、会话待办、复习与设置
 * 走 /tasklist/api 下的对应 POST 接口；会话头部另挂 PendingDock（GET /pending、POST /from-conversation）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tasklist',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React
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
    const QUADRANT_LIST = [
      { key: '重要且紧急', desc: '必做 · 今天或已逾期' },
      { key: '重要不紧急', desc: '必做 · 之后' },
      { key: '紧急不重要', desc: '可选 · 今天或已逾期' },
      { key: '不重要不紧急', desc: '可选 · 之后或无日期' },
    ]
    const QUADRANT_MARKERS = {
      紧急重要: '重要且紧急',
      重要紧急: '重要且紧急',
      重要且紧急: '重要且紧急',
      重要: '重要不紧急',
      紧急: '紧急不重要',
      一般: '不重要不紧急',
      不重要不紧急: '不重要不紧急',
    }
    const REVIEW_RANGES = [
      ['today', '今天'],
      ['week', '本周'],
      ['month', '本月'],
      ['all', '全部'],
    ]
    const INBOX_LIST = '临时任务'
    const apiErrorText = (error) => {
      const message = error?.message ?? String(error)
      return message.includes('未知接口') ? '宿主尚未加载新版任务清单接口，请先重启 DSH' : message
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
      quadGrid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 },
      quadCell: {
        minHeight: 150, padding: 10, borderRadius: 10,
        background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))',
        border: '1px dashed var(--dsw-alias-border-weak, rgba(255,255,255,.12))',
        display: 'flex', flexDirection: 'column', gap: 4,
      },
      quadHead: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13, marginBottom: 4 },
      quadTask: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', borderRadius: 8,
        background: 'var(--dsw-alias-bg-base, rgba(0,0,0,.18))', marginBottom: 4, cursor: 'grab',
      },
      quickBox: {
        display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10, padding: 8,
        borderRadius: 10, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))',
        background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.03))',
      },
      quickField: { display: 'flex', alignItems: 'center', gap: 8 },
      quickInput: {
        flex: 1, minWidth: 0, padding: '5px 2px', border: 'none', outline: 'none',
        background: 'transparent', color: 'inherit', fontSize: 13,
      },
      quickPreview: {
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 8px',
        borderRadius: 8, background: 'var(--dsw-alias-bg-accent-weak, rgba(47,111,237,.12))',
      },
      smallButton: {
        padding: '3px 10px', borderRadius: 999, border: '1px solid currentColor', background: 'transparent',
        color: 'inherit', cursor: 'pointer', fontSize: 12, flex: '0 0 auto',
      },
      reviewRow: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8,
        background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))', marginBottom: 4,
      },
      reviewCard: {
        padding: 10, borderRadius: 10, background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))',
        marginBottom: 10,
      },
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
    const pad2 = (n) => String(n).padStart(2, '0')
    const parseFreeSlots = (text) => {
      const source = (typeof text === 'string' ? text : '').replace(/：/gu, ':').replace(/～/gu, '~')
      const pattern = /(\d{1,2}):(\d{2})\s*(?:-|~|—|–|至|到)\s*(\d{1,2}):(\d{2})/gu
      const slots = []
      let match
      while ((match = pattern.exec(source)) !== null) {
        const startHour = Number(match[1])
        const startMinute = Number(match[2])
        const endHour = Number(match[3])
        const endMinute = Number(match[4])
        if (startHour > 23 || startMinute > 59 || endMinute > 59) {
          return { slots: [], error: '时间格式不正确，请用 HH:MM-HH:MM。' }
        }
        const start = startHour * 60 + startMinute
        const end = endHour === 24 && endMinute === 0 ? 1440 : endHour * 60 + endMinute
        if (endHour > 24 || (endHour === 24 && endMinute !== 0)) {
          return { slots: [], error: '时间格式不正确，请用 HH:MM-HH:MM。' }
        }
        if (end <= start) {
          return { slots: [], error: '每段结束时间必须晚于开始时间。' }
        }
        slots.push({
          start: `${pad2(Math.floor(start / 60))}:${pad2(start % 60)}`,
          end: end === 1440 ? '24:00' : `${pad2(Math.floor(end / 60))}:${pad2(end % 60)}`,
        })
      }
      if (slots.length === 0) {
        return { slots: [], error: '请填写明天空闲时间，例如 09:00-12:00, 14:00-18:00。' }
      }
      const leftover = source.replace(pattern, '').replace(/[\s,，;；、]+/gu, '')
      if (leftover !== '') {
        return { slots: [], error: '时间格式看不懂，请用 HH:MM-HH:MM，多段用逗号分隔。' }
      }
      return { slots, error: '' }
    }
    const localYMDOf = (ms) => {
      const d = new Date(ms)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }
    const fmtDateTime = (ms) => `${fmtDay(ms)} ${fmtTime(ms)}`
    const startOfDayMs = (ms) => {
      const d = new Date(ms)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    }
    const startOfWeekMs = (ms) => {
      const d = new Date(startOfDayMs(ms))
      d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
      return d.getTime()
    }
    const startOfMonthMs = (ms) => {
      const d = new Date(startOfDayMs(ms))
      d.setDate(1)
      return d.getTime()
    }
    /** 与宿主 deriveQuadrant 保持一致：必做=重要，计划日期≤今天=紧急。 */
    const deriveQuadrantClient = (priority, date, now = Date.now()) => {
      const important = priority === '必做' || priority === 'must'
      const urgent = typeof date === 'string' && date !== '' && date <= localYMDOf(now)
      if (important && urgent) return '重要且紧急'
      if (important) return '重要不紧急'
      if (urgent) return '紧急不重要'
      return '不重要不紧急'
    }

    // ---------- 一句话录入解析 ----------

    const WEEKDAY_INDEX = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
    const PERIOD_HOUR = { 上午: 9, 中午: 12, 下午: 14, 傍晚: 18, 晚上: 20 }

    function makeLocalDate(year, month, day) {
      const d = new Date(year, month - 1, day)
      if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
      return d
    }
    function datePartsOf(d) {
      return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() }
    }
    function parseDateWord(match, now) {
      const text = match[0]
      const today = new Date(startOfDayMs(now))
      if (text === '今天' || text === '今日') return datePartsOf(today)
      if (text === '明天' || text === '明日') {
        const d = new Date(today); d.setDate(d.getDate() + 1); return datePartsOf(d)
      }
      if (text === '后天') {
        const d = new Date(today); d.setDate(d.getDate() + 2); return datePartsOf(d)
      }
      if (text === '大后天') {
        const d = new Date(today); d.setDate(d.getDate() + 3); return datePartsOf(d)
      }
      const key = match[1] ?? match[2]
      const index = WEEKDAY_INDEX[key]
      if (index === undefined) return null
      const weekStart = new Date(startOfWeekMs(now))
      let target = new Date(weekStart.getTime())
      target.setDate(target.getDate() + index - 1 + (text.startsWith('下') ? 7 : 0))
      if (!text.startsWith('下') && target.getTime() < today.getTime()) {
        target = new Date(target.getTime()); target.setDate(target.getDate() + 7)
      }
      return datePartsOf(target)
    }
    function applyPeriod(period, hour) {
      if (period === '上午') return hour === 12 ? 0 : hour
      if (period === '中午') return hour < 11 ? hour + 12 : hour
      if (period === '下午' || period === '傍晚' || period === '晚上') return hour < 12 ? hour + 12 : hour
      return hour
    }
    function parseTimeWord(found) {
      if (found[6] !== undefined) return { hour: PERIOD_HOUR[found[6]], minute: 0, periodOnly: true }
      if (found[4] !== undefined) {
        const hour = Number(found[4])
        const minute = Number(found[5])
        if (hour > 23 || minute > 59) return null
        return { hour, minute }
      }
      let hour = Number(found[2])
      if (hour > 23) return null
      let minute = 0
      if (found[3] === '半') minute = 30
      else if (found[3] !== undefined) minute = Number(found[3].replace('分', ''))
      if (Number.isNaN(minute) || minute > 59) return null
      if (found[1] !== undefined) hour = applyPeriod(found[1], hour)
      return { hour, minute }
    }
    function addMinutesToHHMM(hhmm, minutes) {
      const [h, m] = hhmm.split(':').map(Number)
      const total = Math.min(h * 60 + m + minutes, 23 * 60 + 59)
      return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`
    }
    function parseQuickInput(text, now = Date.now()) {
      const claims = []
      const tags = []
      let priority = '可选'
      let quadrant = ''
      function overlaps(start, end) {
        return claims.some(item => start < item.end && end > item.start)
      }
      function claim(start, end, payload) {
        if (overlaps(start, end)) return false
        claims.push({ start, end, ...payload })
        return true
      }
      const tagPattern = /#([^\s#]+)/gu
      let found = tagPattern.exec(text)
      while (found !== null) {
        const content = found[1]
        const start = found.index
        const end = start + found[0].length
        if (QUADRANT_MARKERS[content] !== undefined) {
          if (quadrant === '' && claim(start, end, { kind: 'marker' })) {
            quadrant = QUADRANT_MARKERS[content]
          }
        } else if (content === '必做' || content === '可选') {
          if (claim(start, end, { kind: 'priority' })) priority = content
        } else if (claim(start, end, { kind: 'tag' })) {
          if (!tags.includes(content)) tags.push(content)
        }
        found = tagPattern.exec(text)
      }

      const dateCandidates = []
      const timeCandidates = []
      function scan(pattern, collect, build) {
        pattern.lastIndex = 0
        let match = pattern.exec(text)
        while (match !== null) {
          const start = match.index
          const end = start + match[0].length
          if (!overlaps(start, end)) {
            const value = build(match)
            if (value !== null) collect.push({ start, end, value, text: match[0] })
          }
          match = pattern.exec(text)
        }
      }
      const year = new Date(now).getFullYear()
      scan(/(\d{4})-(\d{1,2})-(\d{1,2})/g, dateCandidates, m => {
        const d = makeLocalDate(Number(m[1]), Number(m[2]), Number(m[3]))
        return d === null ? null : datePartsOf(d)
      })
      scan(/(\d{1,2})月(\d{1,2})日?/g, dateCandidates, m => {
        const d = makeLocalDate(year, Number(m[1]), Number(m[2]))
        return d === null ? null : datePartsOf(d)
      })
      scan(/(\d{1,2})\/(\d{1,2})/g, dateCandidates, m => {
        const d = makeLocalDate(year, Number(m[1]), Number(m[2]))
        return d === null ? null : datePartsOf(d)
      })
      scan(/(\d{1,2})-(\d{1,2})/g, dateCandidates, m => {
        const d = makeLocalDate(year, Number(m[1]), Number(m[2]))
        return d === null ? null : datePartsOf(d)
      })
      scan(/大后天|后天|明天|明日|今天|今日|下(?:周|星期|礼拜)([一二三四五六日天])|(?:周|星期|礼拜)([一二三四五六日天])/g,
        dateCandidates, m => parseDateWord(m, now))
      scan(/(上午|中午|下午|傍晚|晚上)?(\d{1,2})点(半|\d{1,2}分?)?|(\d{1,2}):(\d{2})|(上午|中午|下午|傍晚|晚上)/g,
        timeCandidates, m => parseTimeWord(m))

      dateCandidates.sort((a, b) => a.start - b.start)
      timeCandidates.sort((a, b) => a.start - b.start)
      const notes = []
      if (dateCandidates.length > 1 || timeCandidates.length > 1) notes.push('已取第一个时间')
      const acceptedDate = dateCandidates.length > 0 ? dateCandidates[0] : null
      const acceptedTime = timeCandidates.length > 0 ? timeCandidates[0] : null
      if (acceptedDate === null && acceptedTime === null) notes.push('未识别日期时间')
      else {
        if (acceptedDate !== null) claims.push({ start: acceptedDate.start, end: acceptedDate.end, kind: 'date' })
        if (acceptedTime !== null) claims.push({ start: acceptedTime.start, end: acceptedTime.end, kind: 'time' })
      }

      let date = ''
      let start = ''
      if (acceptedDate !== null) {
        date = `${acceptedDate.value.year}-${pad2(acceptedDate.value.month)}-${pad2(acceptedDate.value.day)}`
        if (acceptedTime !== null) start = `${pad2(acceptedTime.value.hour)}:${pad2(acceptedTime.value.minute)}`
      } else if (acceptedTime !== null) {
        const nowDate = new Date(now)
        const candidate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(),
          acceptedTime.value.hour, acceptedTime.value.minute)
        const base = candidate.getTime() <= now ? new Date(candidate.getTime() + 86_400_000) : candidate
        date = `${base.getFullYear()}-${pad2(base.getMonth() + 1)}-${pad2(base.getDate())}`
        start = `${pad2(acceptedTime.value.hour)}:${pad2(acceptedTime.value.minute)}`
      }
      const end = start === '' ? '' : addMinutesToHHMM(start, 30)

      claims.sort((a, b) => a.start - b.start)
      let title = ''
      let cursor = 0
      for (const item of claims) {
        title += text.slice(cursor, item.start)
        cursor = item.end
      }
      title += text.slice(cursor)
      title = title.replace(/\s+/g, ' ').trim()
      return {
        title,
        date,
        start,
        end,
        priority,
        quadrant,
        derivedQuadrant: deriveQuadrantClient(priority, date, now),
        tags,
        notes,
      }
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
      const [reviewRange, setReviewRange] = useState('week')
      const [quick, setQuick] = useState({ text: '', preview: null, message: '', busy: false })
      const [checkinBusy, setCheckinBusy] = useState(false)
      const [nextdaySlots, setNextdaySlots] = useState('')
      const checkinBusyRef = useRef(false)
      const [settings, setSettings] = useState({ open: false, appId: '', appSecret: '', folderToken: '', webBase: '', notifyTime: '22:00', chatId: '', info: null, message: '' })
      const todayKey = fmtDay(Date.now())
      const tomorrowKey = fmtDay(startOfDayMs(Date.now()) + 86_400_000)
      const nextdaySlotParse = useMemo(() => parseFreeSlots(nextdaySlots), [nextdaySlots])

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
      const [state, setState] = useState({ status: 'idle', tasks: [], error: '', checkinDoneToday: false })

      const load = useCallback(async (quiet = false) => {
        if (!quiet) setState((prev) => ({ ...prev, status: 'loading', error: '' }))
        try {
          const response = await fetch(`${API}/tasks`)
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '读取失败')
          setState({ status: 'ready', tasks: payload.tasks ?? [], error: '', checkinDoneToday: payload.checkinDoneToday === true })
        } catch (error) {
          if (quiet) return
          setState((prev) => ({ ...prev, status: 'error', error: error.message ?? String(error) }))
        }
      }, [])

      useEffect(() => { void load() }, [load])

      // 从飞书改完切回 DSH（或隔一会儿）自动刷新；静默刷新不闪烁加载状态
      useEffect(() => {
        const refresh = () => {
          if (document.visibilityState === 'visible') void load(true)
        }
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        const timer = setInterval(refresh, 15000)
        return () => {
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
          clearInterval(timer)
        }
      }, [load])

      const setStatus = useCallback(async (task) => {
        const next = STATUS[(STATUS.indexOf(task.status) + 1) % STATUS.length]
        const nextCompletedAt = next === '已完成' ? (task.completedAt ?? Date.now()) : null
        // 先乐观更新，失败再回滚
        setState((prev) => ({
          ...prev,
          tasks: prev.tasks.map((item) => (item.recordId === task.recordId
            ? { ...item, status: next, completedAt: nextCompletedAt }
            : item)),
        }))
        try {
          const response = await fetch(`${API}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recordId: task.recordId, status: next }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '回写失败')
          const completedAt = typeof payload.completedAt === 'number' ? payload.completedAt : null
          setState((prev) => ({
            ...prev,
            tasks: prev.tasks.map((item) => (item.recordId === task.recordId
              ? { ...item, status: next, completedAt }
              : item)),
          }))
        } catch (error) {
          setState((prev) => ({
            ...prev,
            error: error.message ?? String(error),
            tasks: prev.tasks.map((item) => (item.recordId === task.recordId
              ? { ...item, status: task.status, completedAt: task.completedAt ?? null }
              : item)),
          }))
        }
      }, [])

      const setQuadrant = useCallback(async (task, quadrant) => {
        if (task.quadrant === quadrant) return
        const previous = task.quadrant
        setState((prev) => ({
          ...prev,
          tasks: prev.tasks.map((item) => (item.recordId === task.recordId ? { ...item, quadrant } : item)),
        }))
        try {
          const response = await fetch(`${API}/quadrant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recordId: task.recordId, quadrant }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '象限回写失败')
        } catch (error) {
          setState((prev) => ({
            ...prev,
            error: apiErrorText(error),
            tasks: prev.tasks.map((item) => (item.recordId === task.recordId ? { ...item, quadrant: previous } : item)),
          }))
        }
      }, [])

      const onQuickText = useCallback((value) => {
        setQuick((prev) => {
          if (value.trim() === '') return { ...prev, text: value, preview: null, message: '' }
          return { ...prev, text: value, preview: parseQuickInput(value, Date.now()), message: '' }
        })
      }, [])

      const confirmQuick = useCallback(async () => {
        const preview = quick.preview
        if (preview === null || preview.title.trim() === '') {
          setQuick((prev) => ({ ...prev, message: '请输入任务标题' }))
          return
        }
        setQuick((prev) => ({ ...prev, busy: true, message: '' }))
        try {
          const response = await fetch(`${API}/quick-add`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: preview.title,
              date: preview.date,
              start: preview.start,
              end: preview.end,
              priority: preview.priority,
              quadrant: preview.quadrant,
              minutes: 30,
              note: preview.tags.length > 0 ? preview.tags.map(tag => `#${tag}`).join(' ') : '',
            }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '添加失败')
          setQuick({ text: '', preview: null, message: `已加入「${INBOX_LIST}」：${payload.code}`, busy: false })
          await load()
        } catch (error) {
          setQuick((prev) => ({ ...prev, busy: false, message: apiErrorText(error) }))
        }
      }, [quick.preview, load])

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
        if (checkinBusyRef.current || state.checkinDoneToday) return
        setNote2('')
        let tomorrowSlots = []
        if (strategy === 'nextday') {
          const parsed = parseFreeSlots(nextdaySlots)
          if (parsed.error !== '') {
            setNote2(parsed.error)
            return
          }
          tomorrowSlots = parsed.slots
        }
        checkinBusyRef.current = true
        setCheckinBusy(true)
        try {
          const items = todays.map((task) => {
            const d = decisionOf(task)
            return { recordId: task.recordId, completed: d.completed, reason: d.reason }
          })
          const response = await fetch(`${API}/checkin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, strategy, tomorrowSlots }),
          })
          const payload = await response.json()
          if (payload.ok !== true) throw new Error(payload.error ?? '提交失败')
          setState((prev) => ({ ...prev, checkinDoneToday: true }))
          const action = strategy === 'postpone'
            ? '按清单整体延后'
            : `排到明天（${tomorrowKey}）空闲时段`
          setNote2(`已记录 ${payload.recorded} 项未完成，已${action} ${payload.moved} 项任务`)
          setDecisions({})
          setNextdaySlots('')
          await load()
        } catch (error) {
          setNote2(error.message ?? String(error))
        } finally {
          checkinBusyRef.current = false
          setCheckinBusy(false)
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
        const pendingMinutes = pending.reduce((sum, task) => sum + Math.max(1, Number(task.minutes) || 0), 0)
        const pendingLists = new Set(pending.map((task) => task.list))
        const completedTodayIds = new Set(todays.filter((task) => decisionOf(task).completed).map((task) => task.recordId))
        const affectedTasks = state.tasks.filter((task) => pendingLists.has(task.list)
          && task.status !== '已完成'
          && task.date !== null
          && fmtDay(task.date) >= todayKey
          && !completedTodayIds.has(task.recordId))
        const nextdayInvalid = strategy === 'nextday' && nextdaySlotParse.error !== ''
        const submitDisabled = checkinBusy || nextdayInvalid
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
                style: { width: '100%', boxSizing: 'border-box', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))', background: 'transparent', color: 'inherit' },
              }),
            )
          }),
          state.checkinDoneToday === true
            ? h('div', { style: { opacity: 0.75 } }, '今日已提交打卡，不能重复提交。')
            : null,
          pending.length === 0 || state.checkinDoneToday === true
            ? null
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
                    h('input', { type: 'radio', checked: strategy === 'nextday', disabled: checkinBusy, onChange: () => setStrategy('nextday') }),
                    '只顺延今天未完成的任务（排到明天空闲时段）',
                  ),
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
                    h('input', { type: 'radio', checked: strategy === 'postpone', disabled: checkinBusy, onChange: () => setStrategy('postpone') }),
                    '按清单整体延后（含今天）',
                  ),
                  h('span', { style: { flex: 1 } }),
                  h('button', {
                    type: 'button',
                    style: { ...btn, fontWeight: 600, cursor: submitDisabled ? 'default' : 'pointer', opacity: submitDisabled ? 0.5 : 1 },
                    disabled: submitDisabled,
                    onClick: () => void doCheckin(),
                  }, checkinBusy ? '提交中…' : '提交'),
                ),
                strategy === 'nextday'
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                      h('span', { style: { opacity: 0.75 } }, `明天（${tomorrowKey}）空闲时间：`),
                      h('input', {
                        type: 'text',
                        value: nextdaySlots,
                        onChange: (event) => setNextdaySlots(event.target.value),
                        placeholder: '例如 09:00-12:00, 14:00-18:00',
                        style: { flex: 1, minWidth: 200, boxSizing: 'border-box', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.12))', background: 'transparent', color: 'inherit' },
                      }),
                    )
                  : null,
                strategy === 'nextday' && nextdaySlots.trim() !== '' && nextdaySlotParse.error !== ''
                  ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-danger, #e5534b)' } }, nextdaySlotParse.error)
                  : null,
                h('div', { style: { fontSize: 12, opacity: 0.65, lineHeight: 1.5 } },
                  strategy === 'postpone'
                    ? `有今天未完成任务的 ${pendingLists.size} 个清单，共 ${affectedTasks.length} 项未完成任务（含今天）整体晚 1 天；其它清单不动。`
                    : nextdaySlotParse.error !== ''
                      ? nextdaySlots.trim() === ''
                        ? `请填写明天（${tomorrowKey}）的空闲时间，例如 09:00-12:00, 14:00-18:00；系统会避开明天已有任务。`
                        : '请先修正上面的时间格式。'
                      : `今天未完成的 ${pending.length} 项（共 ${pendingMinutes} 分钟）会排进上述空闲时间；系统会避开明天已有任务，其它日期不动。`),
              ),
          note2 !== '' ? h('div', { style: { opacity: 0.75 } }, note2) : null,
          stats === null ? null : h('div', { style: { marginTop: 6, padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-subtle, rgba(255,255,255,.04))' } },
            h('div', { style: { fontWeight: 600 } }, `拖延统计：共 ${stats.total} 次`),
            ...stats.topReasons.map(([reason, count]) => h('div', { key: reason, style: { fontSize: 12 } }, `· ${reason}：${count} 次`)),
            ...stats.suggestions.map((s) => h('div', { key: s, style: { fontSize: 12, opacity: 0.85, marginTop: 4 } }, `建议：${s}`)),
          ),
        )
      }

      const renderQuickAdd = () => {
        const preview = quick.preview
        return h('div', { style: css.quickBox },
          h('div', { style: css.quickField },
            h('input', {
              type: 'text',
              value: quick.text,
              placeholder: '一句话添加，如：明天下午交报告 #重要 #必做',
              style: css.quickInput,
              onChange: (event) => onQuickText(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && preview !== null && preview.title.trim() !== '') {
                  event.preventDefault()
                  void confirmQuick()
                }
              },
            }),
            h('span', { style: css.meta }, `进入「${INBOX_LIST}」`),
          ),
          preview === null ? null : h('div', { style: css.quickPreview },
            h('span', { style: { fontWeight: 600 } }, preview.title === '' ? '（标题为空）' : preview.title),
            h('span', { style: css.meta }, [
              preview.date === '' ? '未识别日期' : preview.date,
              preview.start === '' ? '' : `${preview.start}-${preview.end}`,
              preview.priority,
              preview.quadrant === '' ? `自动象限：${preview.derivedQuadrant}` : `象限：${preview.quadrant}`,
            ].filter(Boolean).join(' · ')),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button',
              style: css.smallButton,
              onClick: () => setQuick({ text: '', preview: null, message: '', busy: false }),
            }, '取消'),
            h('button', {
              type: 'button',
              style: { ...css.smallButton, fontWeight: 600 },
              disabled: quick.busy || preview.title.trim() === '',
              onClick: () => void confirmQuick(),
            }, quick.busy ? '添加中…' : '确认添加'),
          ),
          quick.message !== '' ? h('div', { style: { fontSize: 12, opacity: 0.75 } }, quick.message) : null,
        )
      }

      const renderQuadrant = () => {
        const excludedCount = state.tasks.filter((task) => task.inQuadrant === false).length
        const openTasks = state.tasks.filter((task) => task.inQuadrant !== false && task.status !== '已完成')
        return h('div', null,
          renderQuickAdd(),
          h('div', { style: { fontSize: 12, opacity: 0.6, marginBottom: 8 } },
            '拖动卡片可切换象限，改动会写回飞书总览表的「象限」列；在飞书里改这一列也会同步到这里。'),
          excludedCount > 0
            ? h('div', { style: { fontSize: 11.5, opacity: 0.5, marginBottom: 8 } },
                `已隐藏 ${excludedCount} 项「未纳入四象限」的任务（可在飞书总览表「纳入四象限」列调整）。`)
            : null,
          h('div', { style: css.quadGrid },
            ...QUADRANT_LIST.map((quad) => {
              const items = openTasks.filter((task) => task.quadrant === quad.key)
              return h('div', {
                key: quad.key,
                style: css.quadCell,
                onDragOver: (event) => event.preventDefault(),
                onDrop: (event) => {
                  event.preventDefault()
                  const id = event.dataTransfer.getData('text/plain')
                  const task = state.tasks.find((item) => item.recordId === id)
                  if (task !== undefined) void setQuadrant(task, quad.key)
                },
              },
                h('div', { style: css.quadHead },
                  h('span', null, quad.key),
                  h('span', { style: { opacity: 0.55, fontWeight: 400, fontSize: 12 } }, `${items.length} 项 · ${quad.desc}`),
                ),
                items.length === 0
                  ? h('div', { style: { opacity: 0.5, fontSize: 12, padding: '8px 0' } }, '暂无任务')
                  : null,
                ...items.map((task) => h('div', {
                  key: task.recordId,
                  draggable: true,
                  style: css.quadTask,
                  onDragStart: (event) => {
                    event.dataTransfer.setData('text/plain', task.recordId)
                    event.dataTransfer.effectAllowed = 'move'
                  },
                  onClick: () => setDetail(task),
                },
                  h('span', { style: { flex: '0 0 auto', opacity: 0.55, fontSize: 12 } }, task.code),
                  h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title),
                  task.contentRange !== '' && task.contentRange !== undefined
                    ? h('span', { style: { ...css.meta, flex: '0 0 auto', maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis' } }, task.contentRange)
                    : null,
                  h('span', { style: css.meta }, task.date === null ? '未排期' : fmtDay(task.date).slice(5)),
                ))
              )
            }),
          ),
        )
      }

      const renderReview = () => {
        const now = Date.now()
        const todayStr = fmtDay(now)
        const fromMs = reviewRange === 'today'
          ? startOfDayMs(now)
          : reviewRange === 'week'
            ? startOfWeekMs(now)
            : reviewRange === 'month' ? startOfMonthMs(now) : 0
        const fromYMD = localYMDOf(fromMs)
        const dayOf = (task) => (task.originalDate !== '' && task.originalDate !== undefined
          ? task.originalDate
          : (task.date === null ? '' : fmtDay(task.date)))
        const planned = state.tasks.filter((task) => {
          if (reviewRange === 'all') return true
          const ymd = dayOf(task)
          return ymd !== '' && ymd >= fromYMD && ymd <= todayStr
        })
        const completed = state.tasks.filter((task) => {
          if (task.status !== '已完成') return false
          if (reviewRange === 'all') return true
          return typeof task.completedAt === 'number' && task.completedAt >= fromMs && task.completedAt <= now
        }).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
        const donePlanned = planned.filter((task) => task.status === '已完成').length
        const rate = planned.length === 0 ? null : Math.round((donePlanned / planned.length) * 100)
        const quadrantRows = QUADRANT_LIST.map((quad) => {
          const items = planned.filter((task) => task.quadrant === quad.key)
          const done = items.filter((task) => task.status === '已完成').length
          return { key: quad.key, total: items.length, done }
        })
        return h('div', null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' } },
            h('strong', null, '复盘统计'),
            h('span', { style: { flex: 1 } }),
            ...REVIEW_RANGES.map(([key, label]) => h('span', {
              key,
              style: css.tab(reviewRange === key),
              onClick: () => setReviewRange(key),
            }, label)),
          ),
          h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 } },
            [['期内完成', String(completed.length)], ['期内计划', String(planned.length)], ['计划完成率', rate === null ? '—' : `${rate}%`]]
              .map(([label, value]) => h('div', { key: label, style: { ...css.reviewCard, flex: '1 1 120px', marginBottom: 0 } },
                h('div', { style: { fontSize: 12, opacity: 0.6 } }, label),
                h('strong', { style: { fontSize: 28 } }, value),
              )),
          ),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginBottom: 12 } },
            ...quadrantRows.map((row) => h('div', { key: row.key, style: css.reviewRow },
              h('span', { style: { flex: 1 } }, row.key),
              h('span', { style: { opacity: 0.6, fontSize: 12 } }, `${row.done}/${row.total}`),
              h('strong', null, row.total === 0 ? '—' : `${Math.round((row.done / row.total) * 100)}%`),
            )),
          ),
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, `已完成清单（${completed.length}）`),
          completed.length === 0
            ? h('div', { style: { opacity: 0.6 } }, '该时段还没有已完成的任务')
            : completed.map((task) => h('div', {
                key: task.recordId,
                style: { ...css.reviewRow, cursor: 'pointer' },
                onClick: () => setDetail(task),
              },
                h('span', { style: css.meta }, task.code),
                h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title),
                h('span', { style: css.meta }, task.quadrant),
                h('span', { style: css.meta }, task.completedAt === null ? '完成时间未知' : fmtDateTime(task.completedAt)),
              )),
        )
      }

      return h('div', { style: css.page },
        h('div', { style: css.head },
          h('strong', { style: { marginRight: 4 } }, '任务清单'),
          h('span', { style: css.tab(tab === 'list'), onClick: () => setTab('list') }, '清单'),
          h('span', { style: css.tab(tab === 'quad'), onClick: () => setTab('quad') }, '四象限'),
          h('span', { style: css.tab(tab === 'cal'), onClick: () => setTab('cal') }, '日历'),
          h('span', { style: css.tab(tab === 'progress'), onClick: () => setTab('progress') }, '完成进度'),
          h('span', { style: css.tab(tab === 'review'), onClick: () => setTab('review') }, '复盘'),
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
            ? h('div', null,
                renderQuickAdd(),
                ...byList.map(([list, tasks]) => h('div', { key: list, style: css.list },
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
              )))
            : tab === 'quad'
              ? renderQuadrant()
              : tab === 'review'
                ? renderReview()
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
                style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-weak, rgba(255,255,255,.15))', background: 'transparent', color: 'inherit' },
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
            ...[
              ['所属清单', detail.list],
              ['状态', detail.status],
              ['内容范围', detail.contentRange],
              ['优先级', detail.priority],
              ['象限', detail.quadrant],
              ['纳入四象限', detail.inQuadrant === false ? '否' : '是'],
              ['计划日期', detail.date === null ? '' : fmtDay(detail.date)],
              ['耗时(分钟)', String(detail.minutes ?? '')],
              ['完成时间', typeof detail.completedAt === 'number' ? fmtDateTime(detail.completedAt) : ''],
              ['任务编号', detail.code],
              ['清单ID', detail.listId],
              ['完成标志', detail.goal],
              ['开始时刻', detail.startAt === null ? '' : fmtTime(detail.startAt)],
              ['结束时刻', detail.endAt === null ? '' : fmtTime(detail.endAt)],
              ['知识点', detail.knowledge],
              ['自测题', detail.selfTest],
              ['依赖', detail.dependsOn],
              ['执行步骤', detail.steps],
              ['复习节点', detail.review],
              ['交付物', detail.deliverable],
              ['验收标准', detail.acceptance],
              ['风险', detail.risks],
              ['原计划日期', detail.originalDate],
              ['备注', detail.note],
            ].filter(([, value]) => value !== '' && value !== undefined && value !== null)
              .map(([label, value]) => h('div', { key: label, style: css.detailRow },
                h('span', { style: css.detailLabel }, label),
                h('span', { style: css.detailValue }, value),
              )),
          ),
        ),
      )
    }

    /** 会话头部动作：把会话里的提问 / 审批转成任务。 */
    function PendingDock(props) {
      const [pending, setPending] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      const sessionId = typeof props?.sessionId === 'string' && props.sessionId !== ''
        ? props.sessionId
        : (typeof props?.session?.id === 'string' ? props.session.id : '')

      useEffect(() => {
        if (sessionId === '') return undefined
        let stopped = false
        async function loadPending() {
          try {
            const response = await fetch(`${API}/pending?sessionId=${encodeURIComponent(sessionId)}`)
            const payload = await response.json()
            if (stopped) return
            if (payload.ok !== true) {
              const message = String(payload.error ?? '读取待确认事项失败')
              // 宿主还未加载新版接口（例如刚更新客户端代码但尚未重启）时静默跳过
              if (response.status === 404 || message.includes('未知接口')) {
                setPending([])
                setError('')
                return
              }
              throw new Error(message)
            }
            setPending(Array.isArray(payload.items) ? payload.items : [])
            setError('')
          } catch (loadError) {
            if (!stopped) setError(loadError.message ?? String(loadError))
          }
        }
        void loadPending()
        // 提问可能在几秒内就被回答；轮询间隔太长会让提示条只在回答后「闪一下」
        const timer = setInterval(() => { void loadPending() }, 500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [sessionId])

      const addAll = async () => {
        setBusy(true)
        setError('')
        try {
          const codes = []
          for (const entry of pending) {
            const response = await fetch(`${API}/from-conversation`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sessionId,
                entryId: entry.entryId,
                entryType: entry.entryType,
                title: entry.title,
                description: entry.description,
              }),
            })
            const payload = await response.json()
            if (payload.ok !== true) throw new Error(payload.error ?? '加入失败')
            codes.push(payload.code)
          }
          setPending([])
          setMessage(`已加入「${INBOX_LIST}」：${codes.join('、')}`)
          setTimeout(() => setMessage(''), 6000)
        } catch (addError) {
          setError(addError.message ?? String(addError))
        } finally {
          setBusy(false)
        }
      }

      if (pending.length === 0) {
        if (message === '' && error === '') return null
        return h('span', {
          style: { fontSize: 11.5, opacity: 0.75, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 220 },
          title: error !== '' ? error : message,
        }, error !== '' ? error : message)
      }

      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h('span', {
          style: { fontSize: 11.5, opacity: 0.78, whiteSpace: 'nowrap' },
          title: pending.map(item => item.title).filter(Boolean).join('；'),
        }, `待确认 ${pending.length}`),
        error !== '' ? h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-danger, #e5534b)' }, title: error }, '失败') : null,
        h('button', {
          type: 'button',
          style: { ...css.smallButton, fontWeight: 600, fontSize: 11.5, padding: '2px 8px' },
          disabled: busy,
          title: pending.map(item => item.title).filter(Boolean).join('；'),
          onClick: () => void addAll(),
        }, busy ? '加入中…' : `加入${INBOX_LIST}`),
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
        // 待确认事项（提问 / 审批）一键加入任务清单。
        // 注意：提问/审批进行中时，DSH 会用提问面板替换整个 composer，conversation.input.dock
        // 不再渲染；因此入口放在会话头部工具栏，保证提问等待期间始终可见。
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'tasklist-pending',
            order: 60,
            inject: (sessionId) => ({ sessionId }),
          },
          PendingDock,
        ))
      },
    }
  },
})
