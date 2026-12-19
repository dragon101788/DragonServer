import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button, Input, Modal } from 'antd'
import {
  ArrowLeft,
  Bell,
  BookOpen,
  CalendarDays,
  CalendarPlus,
  CalendarRange,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  Eraser,
  ListChecks,
  MapPin,
  MousePointer2,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import {
  calendarApi,
  type CalendarItem,
  type CalendarItemInput,
  type CalendarItemKind,
} from './api'
import { useCalendarStore } from './store'
import { parseQuickAdd } from './nlp'
import i18n from '../i18n'
import './calendar.css'

const WEEKDAYS_ZH = ['一', '二', '三', '四', '五', '六', '日']
const WEEKDAYS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAY_MS = 86_400_000

function isEnglish(): boolean {
  return i18n.language === 'en'
}

function weekdayShort(date: Date): string {
  const index = (date.getDay() + 6) % 7
  return isEnglish() ? WEEKDAYS_EN[index] : WEEKDAYS_ZH[index]
}

function weekdayLabel(date: Date): string {
  const index = (date.getDay() + 6) % 7
  return isEnglish() ? WEEKDAYS_EN[index] : `周${WEEKDAYS_ZH[index]}`
}

function formatMonthDay(date: Date): string {
  if (isEnglish()) return `${MONTHS_EN[date.getMonth()]} ${date.getDate()}`
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

function formatYearMonth(date: Date): string {
  if (isEnglish()) return `${MONTHS_EN[date.getMonth()]} ${date.getFullYear()}`
  return `${date.getFullYear()}年${date.getMonth() + 1}月`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function dateKeyOf(ts: number): string {
  const date = new Date(ts)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function todayKey(): string {
  return dateKeyOf(Date.now())
}

function keyToDate(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year || 1970, (month || 1) - 1, day || 1)
}

function formatDateInput(ts: number | null | undefined, allDay: boolean): string {
  if (!ts) return ''
  const date = new Date(ts)
  const dayPart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  if (allDay) return dayPart
  return `${dayPart}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function parseLocalDateTime(value: string): number | null {
  const text = value.trim()
  if (!text) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(text)
  if (!match) {
    const parsed = new Date(text).getTime()
    return Number.isFinite(parsed) ? parsed : null
  }
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4] || 0),
    Number(match[5] || 0),
    0,
    0,
  )
  return date.getTime()
}

function formatHM(ts: number | null | undefined): string {
  if (!ts) return ''
  const date = new Date(ts)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatItemTime(item: CalendarItem): string {
  if (!item.start_at) return ''
  const start = new Date(item.start_at)
  const startDay = formatMonthDay(start)
  const dateText = item.all_day ? startDay : `${startDay} ${formatHM(item.start_at)}`
  if (item.end_at && item.end_at > item.start_at) {
    const end = new Date(item.end_at)
    const endDay = formatMonthDay(end)
    const sameDay = dateKeyOf(item.end_at) === dateKeyOf(item.start_at)
    if (item.all_day) {
      if (!sameDay) return `${startDay} - ${endDay}`
      return startDay
    }
    if (!sameDay) return `${dateText} - ${endDay} ${formatHM(item.end_at)}`
    const endTime = formatHM(item.end_at)
    if (endTime !== formatHM(item.start_at)) return `${dateText} - ${endTime}`
  }
  return dateText
}

function formatRepeatInterval(minutes: number): string {
  const value = Math.round(minutes)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value % 1440 === 0) return i18n.t('{{count}} 天', { count: value / 1440 })
  if (value % 60 === 0) return i18n.t('{{count}} 小时', { count: value / 60 })
  return i18n.t('{{count}} 分钟', { count: value })
}

type RepeatUnit = 'minute' | 'hour' | 'day'

function splitRepeatInterval(minutes: number): { every: string; unit: RepeatUnit } {
  const value = Math.round(minutes || 0)
  if (value <= 0) return { every: '30', unit: 'minute' }
  if (value % 1440 === 0) return { every: String(value / 1440), unit: 'day' }
  if (value % 60 === 0) return { every: String(value / 60), unit: 'hour' }
  return { every: String(value), unit: 'minute' }
}

function formatRemindText(ts: number | null | undefined): string {
  if (!ts) return ''
  const date = new Date(ts)
  return `${formatMonthDay(date)} ${formatHM(ts)}`
}

type EventRepeatRule = '' | 'daily' | 'weekly' | 'monthly'

function formatRepeatRule(rule: EventRepeatRule | string): string {
  if (rule === 'daily') return i18n.t('每天')
  if (rule === 'weekly') return i18n.t('每周')
  if (rule === 'monthly') return i18n.t('每月')
  return ''
}

function shiftLocalDate(ts: number, days: number): number {
  const date = new Date(ts)
  date.setDate(date.getDate() + days)
  return date.getTime()
}

function dayDelta(oldKey: string, newKey: string): number {
  const oldDate = keyToDate(oldKey)
  const newDate = keyToDate(newKey)
  return Math.round(
    (Date.UTC(newDate.getFullYear(), newDate.getMonth(), newDate.getDate())
      - Date.UTC(oldDate.getFullYear(), oldDate.getMonth(), oldDate.getDate())) / DAY_MS,
  )
}

/** 连续日期范围（含首尾），按时间升序返回 YYYY-MM-DD。 */
function dateRangeKeys(a: string, b: string): string[] {
  const start = a <= b ? a : b
  const end = a <= b ? b : a
  const keys: string[] = []
  const cursor = keyToDate(start)
  const last = keyToDate(end)
  let guard = 0
  while (cursor.getTime() <= last.getTime() && guard < 400) {
    keys.push(dateKeyOf(cursor.getTime()))
    cursor.setDate(cursor.getDate() + 1)
    guard += 1
  }
  return keys
}

function formatRangeText(startKey: string, endKey: string): string {
  const start = formatMonthDay(keyToDate(startKey))
  if (startKey === endKey) return `${start} ${weekdayLabel(keyToDate(startKey))}`
  const end = formatMonthDay(keyToDate(endKey))
  return `${start} - ${end}`
}

/** 整体平移条目时提交的字段（保留时间、重复规则与提醒相对偏移）。 */
function buildShiftPayload(item: CalendarItem, delta: number): Partial<CalendarItemInput> {
  if (item.start_at == null || !delta) return {}
  const newStart = shiftLocalDate(item.start_at, delta)
  const body: Partial<CalendarItemInput> = { start_at: newStart }
  if (item.kind === 'event') {
    if (item.end_at != null) body.end_at = shiftLocalDate(item.end_at, delta)
    if (item.repeat_rule) {
      body.repeat_rule = item.repeat_rule
      if (item.repeat_until != null) {
        body.repeat_until = shiftLocalDate(item.repeat_until, delta)
      }
      if (item.remind_offset_ms != null) {
        body.remind_at = newStart + item.remind_offset_ms
      } else if (item.remind_at != null) {
        body.remind_at = shiftLocalDate(item.remind_at, delta)
      }
    } else if (item.remind_at != null) {
      body.remind_at = shiftLocalDate(item.remind_at, delta)
    }
  } else {
    if (item.end_at != null) body.end_at = shiftLocalDate(item.end_at, delta)
    if (item.repeat_interval_min > 0) {
      body.repeat_interval_min = item.repeat_interval_min
    } else if (item.remind_at != null) {
      body.remind_at = shiftLocalDate(item.remind_at, delta)
    }
  }
  return body
}

interface CalendarMenuItem {
  key: string
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onSelect: () => void
}

interface CalendarMenuState {
  x: number
  y: number
  items: CalendarMenuItem[]
}

function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches,
  )
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)')
    const onChange = () => setNarrow(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return narrow
}

/** 重复日程是否在指定日期发生。 */
function eventOccursOnDay(item: CalendarItem, key: string): boolean {
  if (!item.repeat_rule || item.kind !== 'event' || item.start_at == null) return false
  const startKey = dateKeyOf(item.start_at)
  if (key < startKey) return false
  if (item.repeat_until != null && key > dateKeyOf(item.repeat_until)) return false
  if (item.repeat_rule === 'daily') return true
  const anchor = keyToDate(startKey)
  const date = keyToDate(key)
  if (item.repeat_rule === 'weekly') return date.getDay() === anchor.getDay()
  if (item.repeat_rule === 'monthly') {
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
    return date.getDate() === Math.min(anchor.getDate(), lastDay)
  }
  return false
}

/** 某天发生的重复日程对应的开始/结束时间（沿用开始时间的时刻）。 */
function occurrenceTimesForDay(
  item: CalendarItem,
  key: string,
): { start: number | null; end: number | null } {
  if (!item.repeat_rule || item.start_at == null) {
    return { start: item.start_at, end: item.end_at }
  }
  const anchor = new Date(item.start_at)
  const day = keyToDate(key)
  const start = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    item.all_day ? 0 : anchor.getHours(),
    item.all_day ? 0 : anchor.getMinutes(),
    item.all_day ? 0 : anchor.getSeconds(),
    0,
  ).getTime()
  const duration = item.end_at && item.end_at > item.start_at
    ? item.end_at - item.start_at
    : 0
  return { start, end: duration > 0 ? start + duration : null }
}

function occurrenceDisplayItem(item: CalendarItem, dayKey: string): CalendarItem {
  if (!item.repeat_rule) return item
  const { start, end } = occurrenceTimesForDay(item, dayKey)
  return { ...item, start_at: start, end_at: end }
}

/** 重复日程提醒相对开始时间的偏移（毫秒）。 */
function effectiveRemindAt(item: CalendarItem): number | null {
  if (
    item.repeat_rule
    && item.remind_offset_ms != null
    && item.start_at != null
  ) {
    return item.start_at + item.remind_offset_ms
  }
  return item.remind_at
}

/** 某个日期（YYYY-MM-DD）上显示的所有日程与到期待办。 */
function itemsOnDay(
  items: CalendarItem[],
  key: string,
  includeRepeating = false,
): CalendarItem[] {
  const dayStart = keyToDate(key).getTime()
  const dayEnd = dayStart + DAY_MS
  return items.filter((item) => {
    if (item.kind === 'todo') {
      if (item.start_at != null && dateKeyOf(item.start_at) === key) return true
      if (
        includeRepeating
        && item.repeat_interval_min > 0
        && item.status !== 'done'
        && item.start_at != null
      ) {
        const startKey = dateKeyOf(item.start_at)
        const endKey = item.end_at != null ? dateKeyOf(item.end_at) : null
        return key >= startKey && (endKey == null || key <= endKey)
      }
      return false
    }
    if (item.start_at == null) return false
    if (item.repeat_rule) {
      return eventOccursOnDay(item, key)
    }
    if (item.all_day) {
      const startKey = dateKeyOf(item.start_at)
      const endKey = dateKeyOf(item.end_at ?? item.start_at)
      return key >= startKey && key <= endKey
    }
    const end = item.end_at && item.end_at > item.start_at ? item.end_at : item.start_at
    return item.start_at < dayEnd && end >= dayStart
  })
}

function timedRemindOptions(t: (key: string) => string) {
  return [
    { value: 'none', label: t('不提醒') },
    { value: 'at', label: t('准时提醒') },
    { value: '5', label: t('提前 5 分钟') },
    { value: '15', label: t('提前 15 分钟') },
    { value: '60', label: t('提前 1 小时') },
    { value: '1440', label: t('提前 1 天') },
    { value: 'custom', label: t('自定义时间…') },
  ]
}

function alldayRemindOptions(t: (key: string) => string) {
  return [
    { value: 'none', label: t('不提醒') },
    { value: 'at', label: t('当天 09:00') },
    { value: '1440', label: t('前一天 09:00') },
    { value: '4320', label: t('前三天 09:00') },
    { value: 'custom', label: t('自定义时间…') },
  ]
}

function computeRemindAt(
  mode: string,
  baseStart: number | null,
  allDay: boolean,
): number | null {
  if (!baseStart || mode === 'none' || mode === 'custom') return null
  if (allDay) {
    const morning = new Date(baseStart)
    morning.setHours(9, 0, 0, 0)
    if (mode === 'at') return morning.getTime()
    const days = mode === '1440' ? 1 : mode === '4320' ? 3 : 0
    return morning.getTime() - days * DAY_MS
  }
  if (mode === 'at') return baseStart
  const minutes = Number(mode)
  if (!Number.isFinite(minutes)) return baseStart
  return baseStart - minutes * 60_000
}

function reminderModeFor(item: CalendarItem): string {
  const effective = effectiveRemindAt(item)
  if (!effective) return 'none'
  if (!item.start_at) return 'custom'
  const optionValues = item.all_day
    ? ['at', '1440', '4320']
    : ['at', '5', '15', '60', '1440']
  for (const value of optionValues) {
    if (computeRemindAt(value, item.start_at, item.all_day) === effective) {
      return value
    }
  }
  return 'custom'
}

interface EditorState {
  id: number | null
  kind: CalendarItemKind
  title: string
  notes: string
  location: string
  allDay: boolean
  startValue: string
  endValue: string
  remindMode: string
  customRemindValue: string
  repeatEnabled: boolean
  repeatEvery: string
  repeatUnit: RepeatUnit
  repeatRule: EventRepeatRule
  repeatUntil: string
  status: 'open' | 'done'
}

function defaultStartValue(selectedKey: string): string {
  const isToday = selectedKey === todayKey()
  if (!isToday) return `${selectedKey}T09:00`
  const now = new Date()
  now.setMinutes(0, 0, 0)
  now.setHours(now.getHours() + 1)
  return `${dateKeyOf(now.getTime())}T${pad2(now.getHours())}:00`
}

/** 选择「自定义时间」时的默认提醒时间：全天取当天 09:00，其余取开始/截止时间。 */
function defaultCustomRemindValue(editor: EditorState): string {
  if (!editor.startValue) return ''
  if (editor.kind === 'event' && editor.allDay) {
    const date = keyToDate(editor.startValue.slice(0, 10))
    date.setHours(9, 0, 0, 0)
    return formatDateInput(date.getTime(), false)
  }
  const base = parseLocalDateTime(editor.startValue)
  return base != null ? formatDateInput(base, false) : ''
}

function emptyEditor(selectedKey: string): EditorState {
  const startValue = defaultStartValue(selectedKey)
  const startTs = parseLocalDateTime(startValue) ?? Date.now()
  return {
    id: null,
    kind: 'event',
    title: '',
    notes: '',
    location: '',
    allDay: false,
    startValue,
    endValue: formatDateInput(startTs + 3_600_000, false),
    remindMode: 'none',
    customRemindValue: '',
    repeatEnabled: false,
    repeatEvery: '30',
    repeatUnit: 'minute',
    repeatRule: '',
    repeatUntil: '',
    status: 'open',
  }
}

function editorFromItem(item: CalendarItem): EditorState {
  const mode = reminderModeFor(item)
  const effective = effectiveRemindAt(item)
  const repeat = splitRepeatInterval(item.repeat_interval_min)
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    notes: item.notes || '',
    location: item.location || '',
    allDay: Boolean(item.all_day),
    startValue: formatDateInput(item.start_at, item.kind === 'event' && item.all_day),
    endValue:
      item.kind === 'event'
        ? (item.repeat_rule && item.all_day
          ? ''
          : formatDateInput(item.end_at, Boolean(item.all_day)))
        : item.repeat_interval_min > 0
          ? formatDateInput(item.end_at, false)
          : '',
    remindMode: mode,
    customRemindValue:
      mode === 'custom' && effective ? formatDateInput(effective, false) : '',
    repeatEnabled: item.kind === 'todo' && item.repeat_interval_min > 0,
    repeatEvery: repeat.every,
    repeatUnit: repeat.unit,
    repeatRule: item.kind === 'event' ? (item.repeat_rule || '') : '',
    repeatUntil: item.repeat_until ? formatDateInput(item.repeat_until, true) : '',
    status: item.status,
  }
}

interface CalendarPanelProps {
  onBack: () => void
}

export default function CalendarPanel({ onBack }: CalendarPanelProps) {
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const items = useCalendarStore((state) => state.items)
  const journals = useCalendarStore((state) => state.journals)
  const loading = useCalendarStore((state) => state.loading)
  const refresh = useCalendarStore((state) => state.refresh)
  const refreshJournals = useCalendarStore((state) => state.refreshJournals)
  const applyEvent = useCalendarStore((state) => state.applyEvent)
  const applyJournalEvent = useCalendarStore((state) => state.applyJournalEvent)

  const [cursor, setCursor] = useState<Date>(() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), 1)
  })
  const [selectedKey, setSelectedKey] = useState<string>(() => todayKey())
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [saving, setSaving] = useState(false)
  const [showDone, setShowDone] = useState(false)
  const [viewMode, setViewMode] = useState<'month' | 'week'>('month')
  const [quickText, setQuickText] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [dragItemId, setDragItemId] = useState<number | null>(null)
  const [jContent, setJContent] = useState('')
  const [jDirty, setJDirty] = useState(false)
  const [jSaving, setJSaving] = useState(false)
  const [rangeSel, setRangeSel] = useState<{ anchor: string; end: string } | null>(null)
  const [selectingMode, setSelectingMode] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchBusy, setBatchBusy] = useState<string | null>(null)
  const [shiftDays, setShiftDays] = useState('1')
  const [contextMenu, setContextMenu] = useState<CalendarMenuState | null>(null)
  const isNarrow = useIsNarrow()
  const focusItemId = useCalendarStore((state) => state.focusItemId)
  const focusSeq = useCalendarStore((state) => state.focusSeq)
  const setFocusItem = useCalendarStore((state) => state.setFocusItem)
  const handledFocusRef = useRef(0)
  const journalRef = useRef<HTMLTextAreaElement>(null)
  const suppressClickRef = useRef(false)
  const dragRef = useRef<{ anchor: string; moved: boolean; pointerType: string } | null>(null)
  const longPressRef = useRef<{ timer: number | null; x: number; y: number }>({
    timer: null,
    x: 0,
    y: 0,
  })

  useEffect(() => {
    void refresh()
    void refreshJournals()
    const onVisible = () => {
      if (!document.hidden) {
        void refresh()
        void refreshJournals()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh, refreshJournals])

  const journalByDate = useMemo(
    () => new Map(journals.map((journal) => [journal.date, journal])),
    [journals],
  )
  const savedJournal = journalByDate.get(selectedKey) || null

  const rangeSelInfo = useMemo(() => {
    if (!rangeSel) return null
    const keys = dateRangeKeys(rangeSel.anchor, rangeSel.end)
    if (!keys.length) return null
    const start = keys[0]
    const end = keys[keys.length - 1]
    const itemMap = new Map<number, CalendarItem>()
    for (const key of keys) {
      for (const item of itemsOnDay(items, key, true)) {
        if (!itemMap.has(item.id)) itemMap.set(item.id, item)
      }
    }
    return { keys, start, end, items: [...itemMap.values()] }
  }, [rangeSel, items])

  const rangeKeySet = useMemo(() => new Set(rangeSelInfo?.keys ?? []), [rangeSelInfo])
  const isMultiRange = Boolean(rangeSelInfo && rangeSelInfo.keys.length > 1)
  const showSelectionBar = selectingMode || isMultiRange
  const rangeTodos = useMemo(
    () => (rangeSelInfo?.items ?? []).filter((item) => item.kind === 'todo'),
    [rangeSelInfo],
  )
  const rangeTodoOpen = useMemo(
    () => rangeTodos.filter((item) => item.status !== 'done'),
    [rangeTodos],
  )
  const rangeTodoDone = useMemo(
    () => rangeTodos.filter((item) => item.status === 'done'),
    [rangeTodos],
  )

  // 切换日期或同步到其他端的修改时刷新编辑器（有未保存内容时不覆盖）
  useEffect(() => {
    if (jDirty) return
    const entry = journalByDate.get(selectedKey)
    setJContent(entry?.content || '')
  }, [selectedKey, journalByDate, jDirty])

  const saveJournal = useCallback(async (silent = false): Promise<boolean> => {
    if (jSaving) return false
    const content = jContent.trim()
    if (!content) {
      if (!silent) {
        message.warning(t('请先写点内容'))
        return false
      }
      return true
    }
    setJSaving(true)
    try {
      const result = await calendarApi.saveJournal(selectedKey, { content })
      applyJournalEvent({ action: 'updated', journal: result.journal })
      setJDirty(false)
      if (!silent) message.success(t('日志已保存'))
      return true
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存日志失败'))
      return false
    } finally {
      setJSaving(false)
    }
  }, [jSaving, jContent, selectedKey, message, t, applyJournalEvent])

  // 停止输入片刻后自动保存日志
  useEffect(() => {
    if (!jDirty) return
    const timer = window.setTimeout(() => {
      void saveJournal(true)
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [jDirty, jContent, saveJournal])

  const selectDay = useCallback(async (key: string) => {
    if (key === selectedKey) {
      setRangeSel(null)
      setSelectingMode(false)
      setFocusItem(null)
      return
    }
    if (jDirty && !jSaving) {
      const saved = await saveJournal(true)
      if (!saved) return
    }
    setSelectedKey(key)
    setRangeSel(null)
    setSelectingMode(false)
    setFocusItem(null)
  }, [selectedKey, jDirty, jSaving, saveJournal, setFocusItem])

  const clearRange = useCallback(() => {
    setRangeSel(null)
    setSelectingMode(false)
    setBatchOpen(false)
  }, [])

  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  const startSelectMode = useCallback(() => {
    setRangeSel(null)
    setSelectingMode((prev) => !prev)
    setFocusItem(null)
  }, [setFocusItem])

  const startRangeFrom = useCallback((key: string) => {
    setRangeSel({ anchor: key, end: key })
    setSelectingMode(true)
    setFocusItem(null)
  }, [setFocusItem])

  const focusJournalForDay = useCallback(async (key: string) => {
    await selectDay(key)
    window.setTimeout(() => {
      const el = journalRef.current
      if (!el) return
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      el.focus()
    }, 80)
  }, [selectDay])

  const keyFromPoint = (x: number, y: number): string | null => {
    if (typeof document === 'undefined') return null
    const el = document.elementFromPoint(x, y) as Element | null
    const cell = el?.closest?.('[data-day-key]')
    const key = cell?.getAttribute('data-day-key')
    return key || null
  }

  const beginPointerSelection = (event: React.PointerEvent, key: string) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if ((event.target as Element).closest?.('.calendar-week-item')) return
    if (event.pointerType !== 'mouse' && !selectingMode) return
    const anchor = selectingMode && rangeSel ? rangeSel.anchor : key
    dragRef.current = { anchor, moved: false, pointerType: event.pointerType }
    if (selectingMode) {
      setRangeSel({ anchor, end: key })
    }
  }

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const key = keyFromPoint(event.clientX, event.clientY)
      if (!key) return
      if (key === drag.anchor) {
        if (drag.moved) setRangeSel(null)
        return
      }
      drag.moved = true
      setRangeSel((prev) => {
        if (prev && prev.anchor === drag.anchor && prev.end === key) return prev
        return { anchor: drag.anchor, end: key }
      })
    }
    const finishDrag = () => {
      const drag = dragRef.current
      dragRef.current = null
      if (!drag) return
      if (drag.moved) {
        suppressClickRef.current = true
        setSelectingMode(false)
      }
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (contextMenu) return
      if (editor) return
      if (selectingMode || rangeSel) clearRange()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [contextMenu, editor, selectingMode, rangeSel, clearRange])

  const consumeSuppressedClick = (): boolean => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return true
    }
    return false
  }

  const cancelLongPress = () => {
    if (longPressRef.current.timer != null) {
      window.clearTimeout(longPressRef.current.timer)
      longPressRef.current.timer = null
    }
  }

  const longPressHandlers = (
    open: (x: number, y: number) => void,
    options?: { stop?: boolean; skip?: (target: Element) => boolean },
  ) => ({
    onTouchStart: (event: React.TouchEvent) => {
      if (selectingMode) return
      if (event.touches.length !== 1) return
      const target = event.target as Element
      if (options?.skip?.(target)) return
      if (options?.stop) event.stopPropagation()
      const touch = event.touches[0]
      longPressRef.current.x = touch.clientX
      longPressRef.current.y = touch.clientY
      cancelLongPress()
      longPressRef.current.timer = window.setTimeout(() => {
        longPressRef.current.timer = null
        suppressClickRef.current = true
        try {
          navigator.vibrate?.(12)
        } catch {
          /* 忽略 */
        }
        open(longPressRef.current.x, longPressRef.current.y)
      }, 480)
    },
    onTouchMove: (event: React.TouchEvent) => {
      if (longPressRef.current.timer == null) return
      const touch = event.touches[0]
      if (!touch) return
      if (
        Math.hypot(
          touch.clientX - longPressRef.current.x,
          touch.clientY - longPressRef.current.y,
        ) > 10
      ) {
        cancelLongPress()
      }
    },
    onTouchEnd: cancelLongPress,
    onTouchCancel: cancelLongPress,
  })

  const openMenuAt = (x: number, y: number, menuItems: CalendarMenuItem[]) => {
    if (!menuItems.length) return
    const width = 216
    const height = menuItems.reduce(
      (sum, item) => sum + 36 + (item.separatorBefore ? 9 : 0),
      12,
    )
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - height - 8))
    setContextMenu({ x: left, y: top, items: menuItems })
  }

  const openMenuFromEvent = (event: React.MouseEvent, menuItems: CalendarMenuItem[]) => {
    event.preventDefault()
    event.stopPropagation()
    openMenuAt(event.clientX, event.clientY, menuItems)
  }

  // 通知 / 外部跳转请求定位到指定条目
  useEffect(() => {
    if (focusSeq === handledFocusRef.current) return
    if (focusItemId == null) {
      handledFocusRef.current = focusSeq
      return
    }
    const item = items.find((entry) => entry.id === focusItemId)
    if (!item) {
      if (useCalendarStore.getState().loaded) handledFocusRef.current = focusSeq
      return
    }
    handledFocusRef.current = focusSeq
    let key = item.start_at != null ? dateKeyOf(item.start_at) : todayKey()
    if (item.kind === 'event' && item.repeat_rule && item.remind_at != null) {
      const offset = item.remind_offset_ms || 0
      key = dateKeyOf(item.remind_at - offset)
    } else if (
      item.kind === 'todo'
      && item.repeat_interval_min > 0
      && item.status !== 'done'
      && item.start_at != null
      && item.start_at < Date.now()
    ) {
      key = todayKey()
    }
    setSelectedKey(key)
    setCursor(keyToDate(key))
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        document
          .querySelector('.calendar-agenda-item.focused')
          ?.scrollIntoView({ block: 'nearest' })
      }, 50)
    })
  }, [focusSeq, focusItemId, items])

  const cells = useMemo(() => {
    const year = cursor.getFullYear()
    const month = cursor.getMonth()
    const first = new Date(year, month, 1)
    const offset = (first.getDay() + 6) % 7 // 周一为一周起始
    const start = new Date(year, month, 1 - offset)
    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index)
      return {
        date,
        key: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
        inMonth: date.getMonth() === month,
      }
    })
  }, [cursor])

  const weekDays = useMemo(() => {
    const base = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate())
    const offset = (base.getDay() + 6) % 7
    const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset)
    return Array.from({ length: 7 }, (_, index) => {
      const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + index)
      return { date, key: dateKeyOf(date.getTime()) }
    })
  }, [cursor])

  const searchResults = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return []
    return items.filter((item) => {
      const haystack = `${item.title} ${item.notes || ''} ${item.location || ''}`.toLowerCase()
      return haystack.includes(query)
    })
  }, [items, searchQuery])

  const dayItems = useMemo(
    () => itemsOnDay(items, selectedKey, true),
    [items, selectedKey],
  )
  const openTodos = useMemo(
    () => items.filter((item) => item.kind === 'todo' && item.status !== 'done'),
    [items],
  )
  const doneTodos = useMemo(
    () => items.filter((item) => item.kind === 'todo' && item.status === 'done'),
    [items],
  )
  const selectedLabel = useMemo(() => {
    const date = keyToDate(selectedKey)
    const prefix = selectedKey === todayKey() ? `${t('今天')} · ` : ''
    return `${prefix}${formatMonthDay(date)} ${weekdayLabel(date)}`
  }, [selectedKey, t])

  const openCreate = useCallback((key?: string) => {
    setEditor(emptyEditor(key || selectedKey))
  }, [selectedKey])

  const openAllDayCreate = useCallback((key: string) => {
    setEditor({
      ...emptyEditor(key),
      kind: 'event',
      allDay: true,
      startValue: key,
      endValue: key,
    })
  }, [])

  const openTodoForDay = useCallback((key: string) => {
    setEditor({
      ...emptyEditor(key),
      kind: 'todo',
      startValue: `${key}T09:00`,
      endValue: '',
      remindMode: 'none',
    })
  }, [])

  const openEdit = useCallback((item: CalendarItem) => {
    setEditor(editorFromItem(item))
  }, [])

  const openRangeEditor = useCallback(() => {
    if (!rangeSelInfo || rangeSelInfo.keys.length < 2) return
    setBatchOpen(false)
    setEditor({
      ...emptyEditor(rangeSelInfo.start),
      kind: 'event',
      allDay: true,
      startValue: rangeSelInfo.start,
      endValue: rangeSelInfo.end,
    })
  }, [rangeSelInfo])

  const openDailyRangeEditor = useCallback(() => {
    if (!rangeSelInfo || rangeSelInfo.keys.length < 2) return
    setBatchOpen(false)
    setEditor({
      ...emptyEditor(rangeSelInfo.start),
      kind: 'event',
      allDay: true,
      startValue: rangeSelInfo.start,
      endValue: rangeSelInfo.start,
      repeatRule: 'daily',
      repeatUntil: rangeSelInfo.end,
    })
  }, [rangeSelInfo])

  const goToday = () => {
    const now = new Date()
    setCursor(new Date(now.getFullYear(), now.getMonth(), now.getDate()))
    void selectDay(todayKey())
  }

  const handleDeleteJournal = () => {
    if (!savedJournal) return
    modal.confirm({
      title: t('删除这篇日志？'),
      content: selectedLabel,
      okText: t('删除'),
      okButtonProps: { danger: true },
      cancelText: t('取消'),
      onOk: async () => {
        try {
          await calendarApi.removeJournal(selectedKey)
          applyJournalEvent({ action: 'deleted', date: selectedKey })
          setJContent('')
          setJDirty(false)
        } catch (error) {
          message.error(error instanceof Error ? error.message : t('删除日志失败'))
          throw error
        }
      },
    })
  }

  const changeRange = (delta: number) => {
    setCursor((prev) => {
      if (viewMode === 'week') {
        const next = new Date(prev.getFullYear(), prev.getMonth(), prev.getDate())
        next.setDate(next.getDate() + delta * 7)
        return next
      }
      return new Date(prev.getFullYear(), prev.getMonth() + delta, 1)
    })
  }

  const toggleTodo = async (item: CalendarItem) => {
    const nextStatus = item.status === 'done' ? 'open' : 'done'
    try {
      const result = await calendarApi.update(item.id, { status: nextStatus })
      applyEvent({ action: 'updated', item: result.item })
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('更新待办失败'))
    }
  }

  const snoozeItem = async (item: CalendarItem, minutes: number) => {
    try {
      const result = await calendarApi.snooze(item.id, minutes)
      applyEvent({ action: 'updated', item: result.item })
      const timeText = minutes >= 60
        ? t('{{count}} 小时', { count: minutes / 60 })
        : t('{{count}} 分钟', { count: minutes })
      message.success(t('已推迟 {{time}}', { time: timeText }))
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('稍后提醒失败'))
    }
  }

  const moveItemToDay = async (itemId: number, targetKey: string) => {
    const item = items.find((entry) => entry.id === itemId)
    if (!item) return
    if (item.start_at == null) {
      const start = parseLocalDateTime(`${targetKey}T09:00`)
      if (start == null) return
      try {
        const result = await calendarApi.update(item.id, { start_at: start })
        applyEvent({ action: 'updated', item: result.item })
      } catch (error) {
        message.error(error instanceof Error ? error.message : t('改期失败'))
      }
      return
    }
    const oldKey = dateKeyOf(item.start_at)
    if (oldKey === targetKey) return
    const delta = dayDelta(oldKey, targetKey)
    if (!delta) return
    const body = buildShiftPayload(item, delta)
    try {
      const result = await calendarApi.update(item.id, body)
      applyEvent({ action: 'updated', item: result.item })
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('改期失败'))
    }
  }

  const getDraggedItemId = (event: ReactDragEvent): number | null => {
    const raw = event.dataTransfer.getData('text/plain')
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    return dragItemId
  }

  const handleDropOnDay = (event: ReactDragEvent, key: string) => {
    event.preventDefault()
    const itemId = getDraggedItemId(event)
    setDragItemId(null)
    if (itemId) void moveItemToDay(itemId, key)
  }

  const submitQuickAdd = () => {
    const text = quickText.trim()
    if (!text) return
    const parsed = parseQuickAdd(text, selectedKey)
    const base = emptyEditor(selectedKey)
    setEditor({
      ...base,
      kind: parsed.kind,
      title: parsed.title,
      allDay: parsed.kind === 'event' ? parsed.allDay : false,
      startValue: parsed.startValue || base.startValue,
      endValue: parsed.kind === 'event'
        ? (parsed.startValue ? parsed.endValue : base.endValue)
        : '',
      remindMode: parsed.remindMode,
      customRemindValue: parsed.customRemindValue,
      repeatEnabled: parsed.repeatEnabled,
      repeatEvery: parsed.repeatEvery,
      repeatUnit: parsed.repeatUnit,
      repeatRule: parsed.kind === 'event' ? parsed.repeatRule : '',
      repeatUntil: '',
    })
    setQuickText('')
  }

  const handleDelete = (item: CalendarItem) => {
    modal.confirm({
      title: t('删除这条内容？'),
      content: item.title,
      okText: t('删除'),
      okButtonProps: { danger: true },
      cancelText: t('取消'),
      onOk: async () => {
        try {
          await calendarApi.remove(item.id)
          applyEvent({ action: 'deleted', item_id: item.id })
          setEditor(null)
        } catch (error) {
          message.error(error instanceof Error ? error.message : t('删除失败'))
          throw error
        }
      },
    })
  }

  const deleteItemList = async (list: CalendarItem[]) => {
    if (!list.length) return
    let removed = 0
    let failed = 0
    for (const item of list) {
      try {
        await calendarApi.remove(item.id)
        applyEvent({ action: 'deleted', item_id: item.id })
        removed += 1
      } catch {
        failed += 1
      }
    }
    setEditor((prev) => (
      prev && prev.id != null && list.some((item) => item.id === prev.id) ? null : prev
    ))
    if (removed) message.success(t('已删除 {{count}} 条', { count: removed }))
    if (failed) message.error(t('{{count}} 条删除失败', { count: failed }))
  }

  const confirmDeleteDay = (key: string, list: CalendarItem[]) => {
    if (!list.length) return
    modal.confirm({
      title: t('删除该日全部内容？'),
      content: `${formatRangeText(key, key)} · ${t('将删除该日的 {{count}} 条日程或待办', { count: list.length })}`,
      okText: t('删除'),
      okButtonProps: { danger: true },
      cancelText: t('取消'),
      onOk: () => deleteItemList(list),
    })
  }

  const confirmDeleteRange = (list: CalendarItem[]) => {
    if (!list.length) return
    modal.confirm({
      title: t('删除范围内全部条目？'),
      content: rangeSelInfo
        ? `${formatRangeText(rangeSelInfo.start, rangeSelInfo.end)} · ${t('将删除 {{count}} 条日程或待办', { count: list.length })}`
        : t('将删除 {{count}} 条日程或待办', { count: list.length }),
      okText: t('删除'),
      okButtonProps: { danger: true },
      cancelText: t('取消'),
      onOk: () => deleteItemList(list),
    })
  }

  const batchShift = async () => {
    if (!rangeSelInfo) return
    const delta = Number.parseInt(shiftDays, 10)
    if (!Number.isFinite(delta) || delta === 0) {
      message.warning(t('请填写有效的顺延天数'))
      return
    }
    const list = rangeSelInfo.items.filter((item) => item.start_at != null)
    if (!list.length) return
    setBatchBusy('shift')
    let ok = 0
    let failed = 0
    try {
      for (const item of list) {
        const body = buildShiftPayload(item, delta)
        try {
          const result = await calendarApi.update(item.id, body)
          applyEvent({ action: 'updated', item: result.item })
          ok += 1
        } catch {
          failed += 1
        }
      }
    } finally {
      setBatchBusy(null)
    }
    if (ok) message.success(t('已顺延 {{count}} 条', { count: ok }))
    if (failed) message.error(t('{{count}} 条操作失败', { count: failed }))
  }

  const batchSetTodoStatus = async (target: 'open' | 'done') => {
    const list = (rangeSelInfo?.items ?? []).filter(
      (item) => item.kind === 'todo' && item.status !== target,
    )
    if (!list.length) return
    setBatchBusy(target)
    let ok = 0
    let failed = 0
    try {
      for (const item of list) {
        try {
          const result = await calendarApi.update(item.id, { status: target })
          applyEvent({ action: 'updated', item: result.item })
          ok += 1
        } catch {
          failed += 1
        }
      }
    } finally {
      setBatchBusy(null)
    }
    if (ok) message.success(t('已更新 {{count}} 条待办', { count: ok }))
    if (failed) message.error(t('{{count}} 条操作失败', { count: failed }))
  }

  const buildDayMenu = (key: string): CalendarMenuItem[] => {
    if (isMultiRange && rangeSelInfo && key >= rangeSelInfo.start && key <= rangeSelInfo.end) {
      return [
        {
          key: 'range-create',
          label: t('新建跨天日程'),
          icon: <CalendarPlus size={14} />,
          onSelect: openRangeEditor,
        },
        {
          key: 'range-daily',
          label: t('新建每日重复日程'),
          icon: <Repeat size={14} />,
          onSelect: openDailyRangeEditor,
        },
        {
          key: 'range-batch',
          label: t('批量操作'),
          icon: <ListChecks size={14} />,
          separatorBefore: true,
          onSelect: () => setBatchOpen(true),
        },
        {
          key: 'range-clear',
          label: t('取消框选'),
          icon: <X size={14} />,
          separatorBefore: true,
          onSelect: clearRange,
        },
      ]
    }
    const dayItemsForKey = itemsOnDay(items, key, true)
    return [
      {
        key: 'new-event',
        label: t('新建日程'),
        icon: <CalendarPlus size={14} />,
        onSelect: () => openCreate(key),
      },
      {
        key: 'new-allday',
        label: t('新建全天日程'),
        icon: <CalendarRange size={14} />,
        onSelect: () => openAllDayCreate(key),
      },
      {
        key: 'new-todo',
        label: t('新建待办'),
        icon: <ListChecks size={14} />,
        onSelect: () => openTodoForDay(key),
      },
      {
        key: 'select-range',
        label: t('框选多天'),
        icon: <MousePointer2 size={14} />,
        separatorBefore: true,
        onSelect: () => startRangeFrom(key),
      },
      {
        key: 'journal',
        label: t('写日志'),
        icon: <BookOpen size={14} />,
        onSelect: () => {
          void focusJournalForDay(key)
        },
      },
      {
        key: 'delete-day',
        label: t('删除该日全部内容（{{count}}）', { count: dayItemsForKey.length }),
        icon: <Eraser size={14} />,
        danger: true,
        disabled: dayItemsForKey.length === 0,
        separatorBefore: true,
        onSelect: () => confirmDeleteDay(key, dayItemsForKey),
      },
    ]
  }

  const buildItemMenu = (item: CalendarItem): CalendarMenuItem[] => {
    const done = item.kind === 'todo' && item.status === 'done'
    const canSnooze = item.status !== 'done' && (
      item.kind === 'todo' || item.remind_at != null
    )
    const menuItems: CalendarMenuItem[] = [
      {
        key: 'edit',
        label: t('编辑'),
        icon: <Pencil size={14} />,
        onSelect: () => openEdit(item),
      },
    ]
    if (item.kind === 'todo') {
      menuItems.push({
        key: 'toggle',
        label: done ? t('标记为未完成') : t('标记为已完成'),
        icon: done ? <Circle size={14} /> : <CheckCircle2 size={14} />,
        onSelect: () => {
          void toggleTodo(item)
        },
      })
    }
    if (canSnooze) {
      menuItems.push({
        key: 'snooze-10',
        label: t('稍后 10 分钟'),
        icon: <Bell size={14} />,
        separatorBefore: true,
        onSelect: () => {
          void snoozeItem(item, 10)
        },
      })
      menuItems.push({
        key: 'snooze-60',
        label: t('稍后 1 小时'),
        icon: <Bell size={14} />,
        onSelect: () => {
          void snoozeItem(item, 60)
        },
      })
    }
    menuItems.push({
      key: 'delete',
      label: t('删除'),
      icon: <Trash2 size={14} />,
      danger: true,
      separatorBefore: true,
      onSelect: () => handleDelete(item),
    })
    return menuItems
  }

  const updateEditor = (patch: Partial<EditorState>) => {
    setEditor((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  const changeEditorKind = (kind: CalendarItemKind) => {
    setEditor((prev) => {
      if (!prev) return prev
      if (kind === prev.kind) return prev
      if (kind === 'todo') {
        const datePart = prev.startValue.slice(0, 10)
        const timePart = prev.allDay ? 'T09:00' : (prev.startValue.split('T')[1] || '09:00')
        return {
          ...prev,
          kind,
          allDay: false,
          startValue: datePart ? `${datePart}T${timePart.slice(0, 5)}` : '',
          endValue: '',
          repeatRule: '',
          repeatUntil: '',
          remindMode: prev.remindMode === '4320' ? '1440' : prev.remindMode,
        }
      }
      const startTs = parseLocalDateTime(prev.startValue)
      const endTs = parseLocalDateTime(prev.endValue)
      return {
        ...prev,
        kind,
        allDay: false,
        repeatEnabled: false,
        repeatRule: '',
        repeatUntil: '',
        startValue: startTs ? formatDateInput(startTs, false) : '',
        endValue: endTs ? formatDateInput(endTs, false) : '',
      }
    })
  }

  const toggleEditorRepeat = () => {
    setEditor((prev) => {
      if (!prev) return prev
      const nextEnabled = !prev.repeatEnabled
      if (nextEnabled && !prev.startValue) {
        return {
          ...prev,
          kind: 'todo',
          repeatEnabled: true,
          startValue: defaultStartValue(selectedKey),
          endValue: '',
          remindMode: 'none',
        }
      }
      return { ...prev, repeatEnabled: nextEnabled }
    })
  }

  const toggleEditorAllDay = () => {
    setEditor((prev) => {
      if (!prev || prev.kind !== 'event') return prev
      const nextAllDay = !prev.allDay
      const toDate = (value: string, fallbackTime: string) => {
        if (!value) return ''
        if (nextAllDay) return value.slice(0, 10)
        return value.includes('T') ? value : `${value}T${fallbackTime}`
      }
      return {
        ...prev,
        allDay: nextAllDay,
        startValue: toDate(prev.startValue, '09:00'),
        endValue: toDate(prev.endValue, '10:00'),
        remindMode:
          prev.remindMode === '4320' && !nextAllDay ? '1440' : prev.remindMode,
      }
    })
  }

  const submitEditor = async () => {
    if (!editor || saving) return
    const title = editor.title.trim()
    if (!title) {
      message.warning(t('请填写标题'))
      return
    }
    const allDay = editor.kind === 'event' && editor.allDay
    const repeatEnabled = editor.kind === 'todo' && editor.repeatEnabled
    const eventRepeatRule: EventRepeatRule = editor.kind === 'event' ? editor.repeatRule : ''
    let startAt: number | null
    let endAt: number | null = null
    let repeatUntilAt: number | null = null
    let repeatIntervalMin = 0
    if (editor.kind === 'event') {
      if (eventRepeatRule && editor.repeatUntil) {
        const untilDate = keyToDate(editor.repeatUntil.slice(0, 10))
        repeatUntilAt = untilDate.getTime() + DAY_MS - 1
      }
      if (allDay) {
        startAt = editor.startValue ? keyToDate(editor.startValue.slice(0, 10)).getTime() : null
        endAt = eventRepeatRule
          ? startAt
          : (editor.endValue ? keyToDate(editor.endValue.slice(0, 10)).getTime() : startAt)
      } else {
        startAt = parseLocalDateTime(editor.startValue)
        endAt = parseLocalDateTime(editor.endValue)
      }
      if (startAt == null) {
        message.warning(t('请选择开始时间'))
        return
      }
      if (endAt != null && endAt < startAt) {
        message.warning(t('结束时间不能早于开始时间'))
        return
      }
      if (repeatUntilAt != null && repeatUntilAt < startAt) {
        message.warning(t('重复截止日期不能早于开始时间'))
        return
      }
    } else if (repeatEnabled) {
      startAt = parseLocalDateTime(editor.startValue)
      if (startAt == null) {
        message.warning(t('请选择开始时间'))
        return
      }
      endAt = parseLocalDateTime(editor.endValue)
      if (endAt != null && endAt < startAt) {
        message.warning(t('结束时间不能早于开始时间'))
        return
      }
      const every = Number(editor.repeatEvery)
      const factor = editor.repeatUnit === 'day' ? 1440 : editor.repeatUnit === 'hour' ? 60 : 1
      repeatIntervalMin = Math.round(every * factor)
      if (!Number.isFinite(every) || every <= 0 || repeatIntervalMin < 1) {
        message.warning(t('请填写有效的重复提醒间隔'))
        return
      }
    } else {
      startAt = parseLocalDateTime(editor.startValue)
      endAt = null
    }

    let remindAt: number | null = null
    if (!repeatEnabled) {
      if (editor.remindMode === 'custom') {
        remindAt = parseLocalDateTime(editor.customRemindValue)
        if (remindAt == null) {
          message.warning(t('请选择自定义提醒时间'))
          return
        }
      } else if (editor.remindMode !== 'none') {
        if (startAt == null) {
          message.warning(t('请先设置时间再开启提醒'))
          return
        }
        remindAt = computeRemindAt(editor.remindMode, startAt, allDay)
      }
    }

    const payload: CalendarItemInput = {
      kind: editor.kind,
      title,
      notes: editor.notes,
      location: editor.kind === 'event' ? editor.location : '',
      all_day: allDay,
      start_at: startAt,
      end_at: endAt,
      remind_at: repeatEnabled ? null : remindAt,
      repeat_interval_min: repeatIntervalMin,
      repeat_rule: eventRepeatRule,
      repeat_until: eventRepeatRule ? repeatUntilAt : null,
      status: editor.kind === 'event' ? 'open' : editor.status,
    }
    setSaving(true)
    try {
      const result = editor.id == null
        ? await calendarApi.create(payload)
        : await calendarApi.update(editor.id, payload)
      applyEvent({ action: editor.id == null ? 'created' : 'updated', item: result.item })
      if (result.item.start_at) {
        let key = dateKeyOf(result.item.start_at)
        if (result.item.repeat_rule && result.item.remind_at != null) {
          key = dateKeyOf(result.item.remind_at - (result.item.remind_offset_ms || 0))
        }
        setSelectedKey(key)
        const date = keyToDate(key)
        setCursor(date)
      }
      setRangeSel(null)
      setSelectingMode(false)
      setEditor(null)
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }

  const renderAgendaItem = (item: CalendarItem, dayKey?: string) => {
    const done = item.kind === 'todo' && item.status === 'done'
    const repeating = item.kind === 'todo'
      ? item.repeat_interval_min > 0
      : Boolean(item.repeat_rule)
    const overdue = Boolean(
      item.kind === 'todo'
      && item.status !== 'done'
      && !repeating
      && item.start_at
      && item.start_at < Date.now(),
    )
    const focused = focusItemId === item.id
    const displayItem = dayKey ? occurrenceDisplayItem(item, dayKey) : item
    const repeatLabel = item.kind === 'todo'
      ? t('每 {{interval}}', { interval: formatRepeatInterval(item.repeat_interval_min) })
      : formatRepeatRule(item.repeat_rule)
    const canSnooze = item.status !== 'done' && (
      item.kind === 'todo' || item.remind_at != null
    )
    const showActions = item.status !== 'done' && (item.kind === 'todo' || item.remind_at != null)
    const handleDragStart = (event: ReactDragEvent) => {
      try {
        event.dataTransfer.setData('text/plain', String(item.id))
        event.dataTransfer.effectAllowed = 'move'
      } catch {
        /* 忽略 */
      }
      setDragItemId(item.id)
    }
    return (
      <div
        key={`agenda-${item.id}`}
        className={`calendar-agenda-item${done ? ' done' : ''}${overdue ? ' overdue' : ''}${focused ? ' focused' : ''}`}
        draggable
        onDragStart={handleDragStart}
        onDragEnd={() => setDragItemId(null)}
        onContextMenu={(event) => openMenuFromEvent(event, buildItemMenu(item))}
        {...longPressHandlers(
          (x, y) => openMenuAt(x, y, buildItemMenu(item)),
          { skip: (target) => Boolean(target.closest('.calendar-check, .calendar-quick-actions')) },
        )}
      >
        {item.kind === 'todo' ? (
          <button
            type="button"
            className={`calendar-check${done ? ' checked' : ''}`}
            aria-label={done ? t('标记为未完成') : t('标记为已完成')}
            onClick={(event) => {
              event.stopPropagation()
              void toggleTodo(item)
            }}
          >
            {done && <Check size={12} />}
          </button>
        ) : (
          <span className="calendar-agenda-dot" />
        )}
        <div className="calendar-agenda-body">
          <button
            type="button"
            className="calendar-agenda-main"
            onClick={() => {
              if (consumeSuppressedClick()) return
              openEdit(item)
            }}
          >
            <span className="calendar-agenda-title">
              {item.title}
              {item.kind === 'todo' && <span className="calendar-tag todo">{t('待办')}</span>}
              {repeating && repeatLabel && (
                <span className="calendar-tag repeat">
                  <Repeat size={10} /> {repeatLabel}
                </span>
              )}
            </span>
            <span className="calendar-agenda-meta">
              {displayItem.start_at && (
                <span><Clock size={12} /> {formatItemTime(displayItem)}</span>
              )}
              {item.location && (
                <span><MapPin size={12} /> {item.location}</span>
              )}
              {repeating && !done && item.remind_at && (
                <span><Bell size={12} /> {t('下次提醒 {{time}}', { time: formatRemindText(item.remind_at) })}</span>
              )}
              {repeating && !done && !item.remind_at && (
                <span><Bell size={12} /> {t('重复提醒已结束')}</span>
              )}
              {!repeating && item.remind_at && (
                <span><Bell size={12} /> {formatRemindText(item.remind_at)}</span>
              )}
            </span>
            {item.notes && <span className="calendar-agenda-notes">{item.notes}</span>}
          </button>
          {showActions && (
            <div className="calendar-quick-actions">
              {item.kind === 'todo' && (
                <button
                  type="button"
                  className="calendar-quick-btn done-btn"
                  onClick={(event) => {
                    event.stopPropagation()
                    void toggleTodo(item)
                  }}
                >
                  <Check size={11} /> {t('完成')}
                </button>
              )}
              {canSnooze && (
                <>
                  <button
                    type="button"
                    className="calendar-quick-btn"
                    onClick={(event) => {
                      event.stopPropagation()
                      void snoozeItem(item, 10)
                    }}
                  >
                    <Bell size={11} /> {t('稍后 10 分钟')}
                  </button>
                  <button
                    type="button"
                    className="calendar-quick-btn"
                    onClick={(event) => {
                      event.stopPropagation()
                      void snoozeItem(item, 60)
                    }}
                  >
                    <Bell size={11} /> {t('稍后 1 小时')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  const remindOptions = editor && editor.kind === 'event' && editor.allDay
    ? alldayRemindOptions(t)
    : timedRemindOptions(t)

  const changeRemindMode = (value: string) => {
    setEditor((prev) => {
      if (!prev) return prev
      if (value === 'custom' && !prev.customRemindValue) {
        return {
          ...prev,
          remindMode: value,
          customRemindValue: defaultCustomRemindValue(prev),
        }
      }
      return { ...prev, remindMode: value }
    })
  }

  const repeatSummary = (() => {
    if (!editor || editor.kind !== 'todo' || !editor.repeatEnabled) return ''
    const every = Number(editor.repeatEvery)
    const factor = editor.repeatUnit === 'day' ? 1440 : editor.repeatUnit === 'hour' ? 60 : 1
    const intervalText = formatRepeatInterval(Math.round(every * factor))
    const startTs = parseLocalDateTime(editor.startValue)
    const endTs = parseLocalDateTime(editor.endValue)
    if (!startTs || !intervalText) return ''
    const fmt = (ts: number) => `${formatMonthDay(new Date(ts))} ${formatHM(ts)}`
    const endText = endTs ? t('到 {{time}} 结束', { time: fmt(endTs) }) : t('不设结束时间')
    return t('从 {{start}} 开始，{{end}}，每 {{interval}} 提醒一次，直到手动确认完成为止。', {
      start: fmt(startTs),
      end: endText,
      interval: intervalText,
    })
  })()

  return (
    <div
      className={`calendar-panel${showSelectionBar ? ' has-selection' : ''}`}
      onPointerDownCapture={() => {
        suppressClickRef.current = false
      }}
    >
      <header className="inbox-main-head calendar-head">
        <button
          type="button"
          className="inbox-back-btn"
          aria-label={t('返回消息列表')}
          onClick={onBack}
        >
          <ArrowLeft size={18} />
        </button>
        <div className="inbox-main-title">
          <span className="inbox-main-icon"><CalendarDays size={17} /></span>
          <div>
            <strong>{t('日历 · 待办 · 行程 · 日志')}</strong>
            <span>{t('跨端同步 · 到点通过消息通知提醒 · 每天记录生活')}</span>
          </div>
        </div>
        <Button
          type="primary"
          size="small"
          icon={<Plus size={15} />}
          onClick={() => openCreate()}
        >
          {t('新建')}
        </Button>
      </header>

      <div className="calendar-body">
        <div className="calendar-tools">
          <div className="calendar-quick-add">
            <Sparkles size={15} className="calendar-tool-icon" />
            <input
              className="calendar-native-input"
              value={quickText}
              placeholder={t('快速添加：明天 9:30 开会，提前 15 分钟提醒')}
              onChange={(event) => setQuickText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  submitQuickAdd()
                }
              }}
            />
            <Button
              size="small"
              type="primary"
              disabled={!quickText.trim()}
              onClick={submitQuickAdd}
            >
              {t('识别')}
            </Button>
          </div>
          <div className="calendar-search">
            <Search size={15} className="calendar-tool-icon" />
            <input
              className="calendar-native-input"
              value={searchQuery}
              placeholder={t('搜索日程 / 待办')}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="calendar-search-clear"
                aria-label={t('清空搜索')}
                onClick={() => setSearchQuery('')}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="calendar-grid-card">
          <div className="calendar-toolbar">
            <button
              type="button"
              className="calendar-nav-btn"
              aria-label={viewMode === 'week' ? t('上一周') : t('上个月')}
              onClick={() => changeRange(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <div className="calendar-month-label">
              {viewMode === 'week'
                ? `${formatMonthDay(weekDays[0].date)} - ${formatMonthDay(weekDays[6].date)}`
                : formatYearMonth(cursor)}
              {loading && <span className="calendar-syncing">{t('同步中…')}</span>}
            </div>
            <div className="calendar-view-toggle">
              <button
                type="button"
                className={viewMode === 'month' ? 'active' : ''}
                onClick={() => setViewMode('month')}
              >
                {t('月')}
              </button>
              <button
                type="button"
                className={viewMode === 'week' ? 'active' : ''}
                onClick={() => setViewMode('week')}
              >
                {t('周')}
              </button>
            </div>
            <button
              type="button"
              className="calendar-nav-btn"
              aria-label={viewMode === 'week' ? t('下一周') : t('下个月')}
              onClick={() => changeRange(1)}
            >
              <ChevronRight size={18} />
            </button>
            <button type="button" className="calendar-today-btn" onClick={goToday}>
              {t('今天')}
            </button>
            <button
              type="button"
              className={`calendar-today-btn calendar-select-btn${selectingMode ? ' active' : ''}`}
              title={t('框选多天')}
              aria-pressed={selectingMode}
              onClick={startSelectMode}
            >
              <MousePointer2 size={13} /> {t('框选')}
            </button>
          </div>

          {showSelectionBar && (
            <div className={`calendar-selection-bar${selectingMode ? ' selecting' : ''}`}>
              {rangeSelInfo ? (
                <span className="calendar-selection-label">
                  <MousePointer2 size={14} />
                  {t('已选 {{range}} · {{count}} 天', {
                    range: formatRangeText(rangeSelInfo.start, rangeSelInfo.end),
                    count: rangeSelInfo.keys.length,
                  })}
                  {selectingMode && (
                    <em>
                      {rangeSelInfo.keys.length > 1
                        ? t('继续点击或滑动选择结束日期')
                        : t('再点一天完成选择')}
                    </em>
                  )}
                </span>
              ) : (
                <span className="calendar-selection-label">
                  <MousePointer2 size={14} />
                  {t('框选多天：点击或滑动选择日期')}
                </span>
              )}
              <div className="calendar-selection-actions">
                {isMultiRange && (
                  <>
                    <Button
                      size="small"
                      type="primary"
                      icon={<CalendarPlus size={13} />}
                      onClick={openRangeEditor}
                    >
                      {t('新建跨天日程')}
                    </Button>
                    <Button
                      size="small"
                      icon={<Repeat size={13} />}
                      onClick={openDailyRangeEditor}
                    >
                      {t('新建每日重复')}
                    </Button>
                    <Button
                      size="small"
                      icon={<ListChecks size={13} />}
                      onClick={() => setBatchOpen(true)}
                    >
                      {t('批量操作')}
                    </Button>
                  </>
                )}
                <Button
                  size="small"
                  type="text"
                  icon={<X size={13} />}
                  onClick={clearRange}
                >
                  {selectingMode ? t('取消') : t('取消框选')}
                </Button>
              </div>
            </div>
          )}

          {viewMode === 'week' ? (
            <div className={`calendar-week-grid${selectingMode ? ' selecting' : ''}`}>
              {weekDays.map(({ date, key }) => {
                const cellItems = itemsOnDay(items, key)
                const isToday = key === todayKey()
                const isSelected = key === selectedKey
                const inRange = rangeKeySet.has(key)
                const rangeEdge = inRange && isMultiRange && Boolean(rangeSelInfo)
                return (
                  <div
                    key={key}
                    data-day-key={key}
                    className={`calendar-week-day${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}${inRange ? ' in-range' : ''}${rangeEdge && key === rangeSelInfo?.start ? ' range-start' : ''}${rangeEdge && key === rangeSelInfo?.end ? ' range-end' : ''}`}
                    onPointerDown={(event) => beginPointerSelection(event, key)}
                    onClick={(event) => {
                      if (consumeSuppressedClick()) return
                      if (event.shiftKey) {
                        event.preventDefault()
                        setRangeSel({ anchor: rangeSel?.anchor ?? selectedKey, end: key })
                        setSelectingMode(false)
                        return
                      }
                      if (selectingMode) {
                        const anchor = rangeSel?.anchor ?? key
                        setRangeSel({ anchor, end: key })
                        if (anchor !== key) setSelectingMode(false)
                        return
                      }
                      void selectDay(key)
                    }}
                    onContextMenu={(event) => openMenuFromEvent(event, buildDayMenu(key))}
                    {...longPressHandlers((x, y) => openMenuAt(x, y, buildDayMenu(key)))}
                    onDragOver={(event) => {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'move'
                    }}
                    onDrop={(event) => handleDropOnDay(event, key)}
                  >
                    <div className="calendar-week-day-head">
                      <span>{weekdayShort(date)}</span>
                      <strong>{date.getMonth() + 1}/{date.getDate()}</strong>
                    </div>
                    <div className="calendar-week-day-items">
                      {cellItems.length === 0 && (
                        <span className="calendar-week-empty" />
                      )}
                      {cellItems.map((item) => {
                        const occ = occurrenceTimesForDay(item, key)
                        const done = item.kind === 'todo' && item.status === 'done'
                        return (
                          <button
                            key={item.id}
                            type="button"
                            draggable
                            className={`calendar-week-item${item.kind === 'todo' ? ' todo' : ''}${done ? ' done' : ''}`}
                            onDragStart={(event) => {
                              try {
                                event.dataTransfer.setData('text/plain', String(item.id))
                                event.dataTransfer.effectAllowed = 'move'
                              } catch {
                                /* 忽略 */
                              }
                              setDragItemId(item.id)
                            }}
                            onDragEnd={() => setDragItemId(null)}
                            onContextMenu={(event) => openMenuFromEvent(event, buildItemMenu(item))}
                            {...longPressHandlers(
                              (x, y) => openMenuAt(x, y, buildItemMenu(item)),
                              { stop: true },
                            )}
                            onClick={(event) => {
                              event.stopPropagation()
                              if (consumeSuppressedClick()) return
                              void selectDay(key)
                              openEdit(item)
                            }}
                          >
                            <span className="calendar-week-time">
                              {item.all_day ? t('全天') : (occ.start ? formatHM(occ.start) : '')}
                            </span>
                            <span className="calendar-week-title">{item.title}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <>
              <div className="calendar-weekdays">
                {(isEnglish() ? WEEKDAYS_EN : WEEKDAYS_ZH).map((name) => (
                  <span key={name}>{name}</span>
                ))}
              </div>
              <div className={`calendar-grid${selectingMode ? ' selecting' : ''}`}>
                {cells.map(({ date, key, inMonth }) => {
                  const cellItems = itemsOnDay(items, key)
                  const isToday = key === todayKey()
                  const isSelected = key === selectedKey
                  const inRange = rangeKeySet.has(key)
                  const rangeEdge = inRange && isMultiRange && Boolean(rangeSelInfo)
                  const maxChips = isNarrow ? 4 : 2
                  return (
                    <button
                      key={key}
                      type="button"
                      data-day-key={key}
                      className={`calendar-cell${inMonth ? '' : ' outside'}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}${dragItemId != null ? ' drop-ready' : ''}${inRange ? ' in-range' : ''}${rangeEdge && key === rangeSelInfo?.start ? ' range-start' : ''}${rangeEdge && key === rangeSelInfo?.end ? ' range-end' : ''}`}
                      onPointerDown={(event) => beginPointerSelection(event, key)}
                      onClick={(event) => {
                        if (consumeSuppressedClick()) return
                        if (event.shiftKey) {
                          event.preventDefault()
                          setRangeSel({ anchor: rangeSel?.anchor ?? selectedKey, end: key })
                          setSelectingMode(false)
                          return
                        }
                        if (selectingMode) {
                          const anchor = rangeSel?.anchor ?? key
                          setRangeSel({ anchor, end: key })
                          if (anchor !== key) setSelectingMode(false)
                          return
                        }
                        void selectDay(key)
                      }}
                      onDoubleClick={() => openCreate(key)}
                      onContextMenu={(event) => openMenuFromEvent(event, buildDayMenu(key))}
                      {...longPressHandlers((x, y) => openMenuAt(x, y, buildDayMenu(key)))}
                      onDragOver={(event) => {
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                      }}
                      onDrop={(event) => handleDropOnDay(event, key)}
                    >
                      <span className="calendar-day-top">
                        <span className="calendar-day-num">{date.getDate()}</span>
                        {journalByDate.has(key) && (
                          <span className="calendar-journal-mark" title={t('有日志')}>
                            <BookOpen size={10} />
                          </span>
                        )}
                      </span>
                      <span className="calendar-cell-items">
                        {cellItems.slice(0, maxChips).map((item) => {
                          const occ = occurrenceTimesForDay(item, key)
                          return (
                            <span
                              key={item.id}
                              className={`calendar-chip${item.kind === 'todo' ? ' todo' : ''}${item.status === 'done' ? ' done' : ''}`}
                              title={item.title}
                            >
                              {item.kind === 'event' && !item.all_day && occ.start
                                ? `${formatHM(occ.start)} `
                                : ''}
                              {item.title}
                            </span>
                          )
                        })}
                        {cellItems.length > maxChips && (
                          <span className="calendar-more">+{cellItems.length - maxChips}</span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>

        <div className="calendar-side">
          {searchQuery.trim() && (
            <section className="calendar-card calendar-search-card">
              <div className="calendar-card-head">
                <strong>{t('搜索「{{query}}」', { query: searchQuery.trim() })}</strong>
                <span className="calendar-search-count">{t('{{count}} 条', { count: searchResults.length })}</span>
              </div>
              {searchResults.length === 0 ? (
                <div className="calendar-empty">{t('没有匹配的日程或待办')}</div>
              ) : (
                searchResults.map((item) => renderAgendaItem(item))
              )}
            </section>
          )}

          <section className="calendar-card">
            <div className="calendar-card-head">
              <strong>{selectedLabel}</strong>
              <Button
                size="small"
                type="text"
                icon={<Plus size={14} />}
                onClick={() => openCreate(selectedKey)}
              >
                {t('添加')}
              </Button>
            </div>
            {dayItems.length === 0 ? (
              <div className="calendar-empty">{t('这一天没有日程或待办')}</div>
            ) : (
              dayItems.map((item) => renderAgendaItem(item, selectedKey))
            )}
          </section>

          <section className="calendar-card">
            <div className="calendar-card-head">
              <strong>
                {t('待办')}
                {openTodos.length > 0 && (
                  <span className="calendar-count-pill">{openTodos.length}</span>
                )}
              </strong>
              <Button
                size="small"
                type="text"
                icon={<Plus size={14} />}
                onClick={() => {
                  const base = emptyEditor(selectedKey)
                  setEditor({
                    ...base,
                    kind: 'todo',
                    startValue: '',
                    endValue: '',
                    remindMode: 'none',
                  })
                }}
              >
                {t('新建待办')}
              </Button>
            </div>
            {openTodos.length === 0 ? (
              <div className="calendar-empty">{t('暂无待办')}</div>
            ) : (
              openTodos.map((item) => renderAgendaItem(item))
            )}
            {doneTodos.length > 0 && (
              <div className="calendar-done-block">
                <button
                  type="button"
                  className="calendar-done-toggle"
                  onClick={() => setShowDone((value) => !value)}
                >
                  {showDone ? t('收起') : t('展开')}
                  {t('已完成（{{count}}）', { count: doneTodos.length })}
                </button>
                {showDone && doneTodos.map((item) => renderAgendaItem(item))}
              </div>
            )}
          </section>

          <section className="calendar-card calendar-journal-card">
            <div className="calendar-card-head">
              <strong><BookOpen size={14} /> {t('日志')}</strong>
              <div className="calendar-journal-actions">
                <span className="calendar-journal-status">
                  {jSaving
                    ? t('保存中…')
                    : jDirty
                      ? t('未保存')
                      : savedJournal
                        ? t('已保存 {{time}}', { time: formatRemindText(savedJournal.updated_at) })
                        : ''}
                </span>
                {savedJournal && (
                  <button
                    type="button"
                    className="calendar-journal-delete"
                    aria-label={t('删除日志')}
                    title={t('删除日志')}
                    onClick={handleDeleteJournal}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            </div>
            <textarea
              ref={journalRef}
              className="calendar-journal-text calendar-journal-inline"
              value={jContent}
              maxLength={50000}
              placeholder={t('写下今天的日志…')}
              onChange={(event) => {
                setJContent(event.target.value)
                setJDirty(true)
              }}
              onBlur={() => {
                if (jDirty && !jSaving) void saveJournal(true)
              }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  void saveJournal()
                }
              }}
            />
          </section>
        </div>
      </div>

      <Modal
        open={batchOpen && isMultiRange}
        title={t('多天编辑')}
        onCancel={() => setBatchOpen(false)}
        destroyOnHidden
        width={isNarrow ? '94vw' : 540}
        footer={
          <div className="calendar-editor-footer">
            <span className="calendar-editor-spacer" />
            <Button onClick={() => setBatchOpen(false)}>{t('关闭')}</Button>
          </div>
        }
      >
        {rangeSelInfo && isMultiRange && (
          <div className="calendar-batch">
            <div className="calendar-batch-summary">
              <strong>
                {t('已选 {{range}} · {{count}} 天', {
                  range: formatRangeText(rangeSelInfo.start, rangeSelInfo.end),
                  count: rangeSelInfo.keys.length,
                })}
              </strong>
              <span>
                {t('范围内共 {{count}} 条日程 / 待办', {
                  count: rangeSelInfo.items.length,
                })}
              </span>
            </div>

            <section className="calendar-batch-section">
              <h4>{t('新建')}</h4>
              <div className="calendar-batch-buttons">
                <Button icon={<CalendarPlus size={14} />} onClick={openRangeEditor}>
                  {t('新建跨天日程')}
                </Button>
                <Button icon={<Repeat size={14} />} onClick={openDailyRangeEditor}>
                  {t('新建每日重复日程')}
                </Button>
              </div>
              <small className="calendar-hint">
                {t('新建日程会打开完整编辑器，可继续设置提醒、地点等。')}
              </small>
            </section>

            <section className="calendar-batch-section">
              <h4>{t('顺延日期')}</h4>
              <div className="calendar-batch-shift">
                <span>{t('将范围内全部条目顺延')}</span>
                <input
                  className="calendar-native-input calendar-batch-number"
                  type="number"
                  min={1}
                  step={1}
                  value={shiftDays}
                  onChange={(event) => setShiftDays(event.target.value)}
                />
                <span>{t('天')}</span>
                <Button
                  loading={batchBusy === 'shift'}
                  disabled={rangeSelInfo.items.length === 0 || !shiftDays.trim()}
                  onClick={() => {
                    void batchShift()
                  }}
                >
                  {t('顺延')}
                </Button>
              </div>
              {rangeSelInfo.items.some((item) => item.repeat_rule || item.repeat_interval_min > 0) && (
                <small className="calendar-hint">
                  {t('重复日程 / 重复提醒会整体调整开始时间。')}
                </small>
              )}
            </section>

            <section className="calendar-batch-section">
              <h4>{t('待办与日程操作')}</h4>
              {rangeSelInfo.items.length === 0 ? (
                <div className="calendar-empty">{t('范围内没有日程或待办')}</div>
              ) : (
                <div className="calendar-batch-buttons">
                  <Button
                    icon={<CheckCircle2 size={14} />}
                    disabled={rangeTodoOpen.length === 0}
                    loading={batchBusy === 'done'}
                    onClick={() => {
                      void batchSetTodoStatus('done')
                    }}
                  >
                    {t('完成待办（{{count}}）', { count: rangeTodoOpen.length })}
                  </Button>
                  <Button
                    icon={<RotateCcw size={14} />}
                    disabled={rangeTodoDone.length === 0}
                    loading={batchBusy === 'open'}
                    onClick={() => {
                      void batchSetTodoStatus('open')
                    }}
                  >
                    {t('恢复待办（{{count}}）', { count: rangeTodoDone.length })}
                  </Button>
                  <Button
                    danger
                    icon={<Eraser size={14} />}
                    disabled={rangeTodoDone.length === 0}
                    onClick={() => confirmDeleteRange(rangeTodoDone)}
                  >
                    {t('删除已完成待办（{{count}}）', { count: rangeTodoDone.length })}
                  </Button>
                  <Button
                    danger
                    icon={<Trash2 size={14} />}
                    onClick={() => confirmDeleteRange(rangeSelInfo.items)}
                  >
                    {t('删除范围内全部条目（{{count}}）', {
                      count: rangeSelInfo.items.length,
                    })}
                  </Button>
                </div>
              )}
            </section>
          </div>
        )}
      </Modal>

      <Modal
        open={editor !== null}
        title={editor?.id == null ? t('新建日程 / 待办') : t('编辑日程 / 待办')}
        onCancel={() => setEditor(null)}
        destroyOnHidden
        width={isNarrow ? '94vw' : 520}
        footer={
          <div className="calendar-editor-footer">
            {editor?.id != null && (
              <Button
                danger
                type="text"
                icon={<Trash2 size={14} />}
                onClick={() => {
                  const current = items.find((item) => item.id === editor.id)
                  if (current) handleDelete(current)
                }}
              >
                {t('删除')}
              </Button>
            )}
            <span className="calendar-editor-spacer" />
            <Button onClick={() => setEditor(null)}>{t('取消')}</Button>
            <Button type="primary" loading={saving} onClick={() => void submitEditor()}>
              {t('保存')}
            </Button>
          </div>
        }
      >
        {editor && (
          <div className="calendar-editor">
            <div className="calendar-kind-switch">
              <button
                type="button"
                className={editor.kind === 'event' ? 'active' : ''}
                onClick={() => changeEditorKind('event')}
              >
                {t('日程')}
              </button>
              <button
                type="button"
                className={editor.kind === 'todo' ? 'active' : ''}
                onClick={() => changeEditorKind('todo')}
              >
                {t('待办')}
              </button>
            </div>

            <label className="calendar-field">
              <span>{t('标题')}</span>
              <Input
                value={editor.title}
                autoFocus
                maxLength={200}
                placeholder={editor.kind === 'event' ? t('例如：团队会议') : t('例如：交周报')}
                onChange={(event) => updateEditor({ title: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void submitEditor()
                  }
                }}
              />
            </label>

            {editor.kind === 'event' && (
              <label className="calendar-checkbox-line">
                <input
                  type="checkbox"
                  checked={editor.allDay}
                  onChange={toggleEditorAllDay}
                />
                <span>{t('全天')}</span>
              </label>
            )}

            <div className={`calendar-field-row${(editor.kind === 'todo' && !editor.repeatEnabled) || (editor.kind === 'event' && editor.repeatRule && editor.allDay) ? ' single' : ''}`}>
              <label className="calendar-field">
                <span>
                  {editor.kind === 'todo'
                    ? (editor.repeatEnabled ? t('开始时间') : t('截止时间（可选）'))
                    : t('开始时间')}
                </span>
                <input
                  className="calendar-native-input"
                  type={editor.kind === 'event' && editor.allDay ? 'date' : 'datetime-local'}
                  value={editor.kind === 'event' && editor.allDay
                    ? editor.startValue.slice(0, 10)
                    : editor.startValue}
                  onChange={(event) => updateEditor({ startValue: event.target.value })}
                />
              </label>
              {!((editor.kind === 'event' && editor.repeatRule && editor.allDay))
                && (editor.kind === 'event' || (editor.kind === 'todo' && editor.repeatEnabled)) && (
                <label className="calendar-field">
                  <span>
                    {editor.kind === 'todo' ? t('结束时间（可选，到此后不再提醒）') : t('结束时间（可选）')}
                  </span>
                  <input
                    className="calendar-native-input"
                    type={editor.kind === 'event' && editor.allDay ? 'date' : 'datetime-local'}
                    value={editor.kind === 'event' && editor.allDay
                      ? editor.endValue.slice(0, 10)
                      : editor.endValue}
                    onChange={(event) => updateEditor({ endValue: event.target.value })}
                  />
                </label>
              )}
            </div>

            {editor.kind === 'event' && (
              <div className="calendar-repeat-block">
                <label className="calendar-field">
                  <span>{t('重复')}</span>
                  <select
                    className="calendar-native-input"
                    value={editor.repeatRule}
                    onChange={(event) => updateEditor({
                      repeatRule: event.target.value as EventRepeatRule,
                    })}
                  >
                    <option value="">{t('不重复')}</option>
                    <option value="daily">{t('每天')}</option>
                    <option value="weekly">{t('每周')}</option>
                    <option value="monthly">{t('每月')}</option>
                  </select>
                </label>
                {editor.repeatRule && (
                  <label className="calendar-field">
                    <span>{t('重复截止日期（可选）')}</span>
                    <input
                      className="calendar-native-input"
                      type="date"
                      value={editor.repeatUntil}
                      onChange={(event) => updateEditor({ repeatUntil: event.target.value })}
                    />
                  </label>
                )}
                {editor.repeatRule && (
                  <small className="calendar-hint">
                    {t('修改将应用于整个重复系列；提醒按与开始时间的相对提前量应用到每次。')}
                  </small>
                )}
              </div>
            )}

            {editor.kind === 'todo' && (
              <div className="calendar-repeat-block">
                <label className="calendar-checkbox-line">
                  <input
                    type="checkbox"
                    checked={editor.repeatEnabled}
                    onChange={toggleEditorRepeat}
                  />
                  <span>{t('重复提醒，直到手动标记完成')}</span>
                </label>
                {editor.repeatEnabled && (
                  <>
                    <div className="calendar-repeat-row">
                      <span>{t('每隔')}</span>
                      <input
                        className="calendar-native-input calendar-repeat-number"
                        type="number"
                        min={1}
                        step={1}
                        value={editor.repeatEvery}
                        onChange={(event) => updateEditor({ repeatEvery: event.target.value })}
                      />
                      <select
                        className="calendar-native-input calendar-repeat-unit"
                        value={editor.repeatUnit}
                        onChange={(event) => updateEditor({
                          repeatUnit: event.target.value as RepeatUnit,
                        })}
                      >
                        <option value="minute">{t('分钟')}</option>
                        <option value="hour">{t('小时')}</option>
                        <option value="day">{t('天')}</option>
                      </select>
                      <span>{t('提醒一次')}</span>
                    </div>
                    {repeatSummary && (
                      <small className="calendar-hint calendar-repeat-summary">{repeatSummary}</small>
                    )}
                    <small className="calendar-hint">
                      {t('首次提醒为开始时间；每次到点通过消息中心提醒，手动勾选完成后停止。')}
                    </small>
                  </>
                )}
              </div>
            )}

            {!(editor.kind === 'todo' && editor.repeatEnabled) && (
              <label className="calendar-field">
                <span>{t('提醒')}</span>
                <select
                  className="calendar-native-input"
                  value={editor.remindMode}
                  disabled={
                    editor.kind === 'todo'
                    && !editor.startValue
                    && editor.remindMode !== 'custom'
                  }
                  onChange={(event) => changeRemindMode(event.target.value)}
                >
                  {remindOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {editor.remindMode === 'custom' && (
                  <input
                    className="calendar-native-input calendar-custom-remind"
                    type="datetime-local"
                    value={editor.customRemindValue}
                    onChange={(event) => updateEditor({ customRemindValue: event.target.value })}
                  />
                )}
                {editor.kind === 'todo' && !editor.startValue && editor.remindMode !== 'custom' && (
                  <small className="calendar-hint">{t('设置截止时间后可以选择提醒')}</small>
                )}
                {editor.remindMode !== 'none' && (
                  <small className="calendar-hint">
                    {t('到点后会通过消息中心发送提醒（应用内提示 + 手机系统通知）')}
                  </small>
                )}
              </label>
            )}

            {editor.kind === 'event' && (
              <label className="calendar-field">
                <span>{t('地点（可选）')}</span>
                <Input
                  value={editor.location}
                  maxLength={300}
                  placeholder={t('例如：会议室 / 线上')}
                  onChange={(event) => updateEditor({ location: event.target.value })}
                />
              </label>
            )}

            <label className="calendar-field">
              <span>{t('备注（可选）')}</span>
              <Input.TextArea
                value={editor.notes}
                rows={3}
                maxLength={5000}
                placeholder={t('补充说明…')}
                onChange={(event) => updateEditor({ notes: event.target.value })}
              />
            </label>
          </div>
        )}
      </Modal>

      <CalendarContextMenu menu={contextMenu} onClose={closeContextMenu} />
    </div>
  )
}

function CalendarContextMenu({
  menu,
  onClose,
}: {
  menu: CalendarMenuState | null
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })

  useLayoutEffect(() => {
    if (!menu || !ref.current) return
    const rect = ref.current.getBoundingClientRect()
    const pad = 8
    let left = menu.x
    let top = menu.y
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad)
    }
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - rect.height - pad)
    }
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }))
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onViewportChange = () => onClose()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [menu, onClose])

  if (!menu) return null

  return (
    <>
      <div className="calendar-menu-backdrop" onPointerDown={onClose} />
      <div
        ref={ref}
        className="calendar-context-menu"
        role="menu"
        style={{ left: pos.left, top: pos.top }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {menu.items.map((item) => (
          <Fragment key={item.key}>
            {item.separatorBefore && <div className="calendar-menu-sep" />}
            <button
              type="button"
              role="menuitem"
              className={`calendar-menu-item${item.danger ? ' danger' : ''}`}
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) return
                onClose()
                item.onSelect()
              }}
            >
              {item.icon && <span className="calendar-menu-icon">{item.icon}</span>}
              <span>{item.label}</span>
            </button>
          </Fragment>
        ))}
      </div>
    </>
  )
}
