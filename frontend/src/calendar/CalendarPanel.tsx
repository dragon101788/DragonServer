import { useCallback, useEffect, useMemo, useState } from 'react'
import { App as AntdApp, Button, Input, Modal } from 'antd'
import {
  ArrowLeft,
  Bell,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  MapPin,
  Plus,
  Repeat,
  Trash2,
} from 'lucide-react'
import {
  calendarApi,
  type CalendarItem,
  type CalendarItemInput,
  type CalendarItemKind,
} from './api'
import { useCalendarStore } from './store'
import './calendar.css'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const DAY_MS = 86_400_000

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
  const startDay = `${start.getMonth() + 1}月${start.getDate()}日`
  const dateText = item.all_day ? startDay : `${startDay} ${formatHM(item.start_at)}`
  if (item.end_at && item.end_at > item.start_at) {
    const end = new Date(item.end_at)
    const endDay = `${end.getMonth() + 1}月${end.getDate()}日`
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
  if (value % 1440 === 0) return `${value / 1440} 天`
  if (value % 60 === 0) return `${value / 60} 小时`
  return `${value} 分钟`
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
  return `${date.getMonth() + 1}月${date.getDate()}日 ${formatHM(ts)}`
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
    if (item.all_day) {
      const startKey = dateKeyOf(item.start_at)
      const endKey = dateKeyOf(item.end_at ?? item.start_at)
      return key >= startKey && key <= endKey
    }
    const end = item.end_at && item.end_at > item.start_at ? item.end_at : item.start_at
    return item.start_at < dayEnd && end >= dayStart
  })
}

const TIMED_REMIND_OPTIONS = [
  { value: 'none', label: '不提醒' },
  { value: 'at', label: '准时提醒' },
  { value: '5', label: '提前 5 分钟' },
  { value: '15', label: '提前 15 分钟' },
  { value: '60', label: '提前 1 小时' },
  { value: '1440', label: '提前 1 天' },
  { value: 'custom', label: '自定义时间…' },
]

const ALLDAY_REMIND_OPTIONS = [
  { value: 'none', label: '不提醒' },
  { value: 'at', label: '当天 09:00' },
  { value: '1440', label: '前一天 09:00' },
  { value: '4320', label: '前三天 09:00' },
  { value: 'custom', label: '自定义时间…' },
]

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
  if (!item.remind_at) return 'none'
  if (!item.start_at) return 'custom'
  const options = item.all_day ? ALLDAY_REMIND_OPTIONS : TIMED_REMIND_OPTIONS
  for (const option of options) {
    if (option.value === 'none' || option.value === 'custom') continue
    if (computeRemindAt(option.value, item.start_at, item.all_day) === item.remind_at) {
      return option.value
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
    status: 'open',
  }
}

function editorFromItem(item: CalendarItem): EditorState {
  const mode = reminderModeFor(item)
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
        ? formatDateInput(item.end_at, Boolean(item.all_day))
        : item.repeat_interval_min > 0
          ? formatDateInput(item.end_at, false)
          : '',
    remindMode: mode,
    customRemindValue:
      mode === 'custom' ? formatDateInput(item.remind_at, false) : '',
    repeatEnabled: item.kind === 'todo' && item.repeat_interval_min > 0,
    repeatEvery: repeat.every,
    repeatUnit: repeat.unit,
    status: item.status,
  }
}

interface CalendarPanelProps {
  onBack: () => void
}

export default function CalendarPanel({ onBack }: CalendarPanelProps) {
  const { message, modal } = AntdApp.useApp()
  const items = useCalendarStore((state) => state.items)
  const loading = useCalendarStore((state) => state.loading)
  const refresh = useCalendarStore((state) => state.refresh)
  const applyEvent = useCalendarStore((state) => state.applyEvent)

  const [cursor, setCursor] = useState<Date>(() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), 1)
  })
  const [selectedKey, setSelectedKey] = useState<string>(() => todayKey())
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [saving, setSaving] = useState(false)
  const [showDone, setShowDone] = useState(false)

  useEffect(() => {
    void refresh()
    const onVisible = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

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
    const week = ['日', '一', '二', '三', '四', '五', '六'][date.getDay()]
    const prefix = selectedKey === todayKey() ? '今天 · ' : ''
    return `${prefix}${date.getMonth() + 1}月${date.getDate()}日 周${week}`
  }, [selectedKey])

  const openCreate = useCallback((key?: string) => {
    setEditor(emptyEditor(key || selectedKey))
  }, [selectedKey])

  const openEdit = useCallback((item: CalendarItem) => {
    setEditor(editorFromItem(item))
  }, [])

  const goToday = () => {
    const now = new Date()
    setCursor(new Date(now.getFullYear(), now.getMonth(), 1))
    setSelectedKey(todayKey())
  }

  const changeMonth = (delta: number) => {
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth() + delta, 1))
  }

  const toggleTodo = async (item: CalendarItem) => {
    const nextStatus = item.status === 'done' ? 'open' : 'done'
    try {
      const result = await calendarApi.update(item.id, { status: nextStatus })
      applyEvent({ action: 'updated', item: result.item })
    } catch (error) {
      message.error(error instanceof Error ? error.message : '更新待办失败')
    }
  }

  const handleDelete = (item: CalendarItem) => {
    modal.confirm({
      title: '删除这条内容？',
      content: item.title,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await calendarApi.remove(item.id)
          applyEvent({ action: 'deleted', item_id: item.id })
          setEditor(null)
        } catch (error) {
          message.error(error instanceof Error ? error.message : '删除失败')
          throw error
        }
      },
    })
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
      message.warning('请填写标题')
      return
    }
    const allDay = editor.kind === 'event' && editor.allDay
    const repeatEnabled = editor.kind === 'todo' && editor.repeatEnabled
    let startAt: number | null
    let endAt: number | null = null
    let repeatIntervalMin = 0
    if (editor.kind === 'event') {
      if (allDay) {
        startAt = editor.startValue ? keyToDate(editor.startValue.slice(0, 10)).getTime() : null
        endAt = editor.endValue ? keyToDate(editor.endValue.slice(0, 10)).getTime() : startAt
      } else {
        startAt = parseLocalDateTime(editor.startValue)
        endAt = parseLocalDateTime(editor.endValue)
      }
      if (startAt == null) {
        message.warning('请选择开始时间')
        return
      }
      if (endAt != null && endAt < startAt) {
        message.warning('结束时间不能早于开始时间')
        return
      }
    } else if (repeatEnabled) {
      startAt = parseLocalDateTime(editor.startValue)
      if (startAt == null) {
        message.warning('请选择开始时间')
        return
      }
      endAt = parseLocalDateTime(editor.endValue)
      if (endAt != null && endAt < startAt) {
        message.warning('结束时间不能早于开始时间')
        return
      }
      const every = Number(editor.repeatEvery)
      const factor = editor.repeatUnit === 'day' ? 1440 : editor.repeatUnit === 'hour' ? 60 : 1
      repeatIntervalMin = Math.round(every * factor)
      if (!Number.isFinite(every) || every <= 0 || repeatIntervalMin < 1) {
        message.warning('请填写有效的重复提醒间隔')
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
          message.warning('请选择自定义提醒时间')
          return
        }
      } else if (editor.remindMode !== 'none') {
        if (startAt == null) {
          message.warning('请先设置时间再开启提醒')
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
      status: editor.kind === 'event' ? 'open' : editor.status,
    }
    setSaving(true)
    try {
      const result = editor.id == null
        ? await calendarApi.create(payload)
        : await calendarApi.update(editor.id, payload)
      applyEvent({ action: editor.id == null ? 'created' : 'updated', item: result.item })
      if (result.item.start_at) {
        const key = dateKeyOf(result.item.start_at)
        setSelectedKey(key)
        const date = keyToDate(key)
        setCursor(new Date(date.getFullYear(), date.getMonth(), 1))
      }
      setEditor(null)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const renderAgendaItem = (item: CalendarItem) => {
    const done = item.kind === 'todo' && item.status === 'done'
    const repeating = item.kind === 'todo' && item.repeat_interval_min > 0
    const overdue = Boolean(
      item.kind === 'todo'
      && item.status !== 'done'
      && !repeating
      && item.start_at
      && item.start_at < Date.now(),
    )
    return (
      <div
        key={`agenda-${item.id}`}
        className={`calendar-agenda-item${done ? ' done' : ''}${overdue ? ' overdue' : ''}`}
      >
        {item.kind === 'todo' ? (
          <button
            type="button"
            className={`calendar-check${done ? ' checked' : ''}`}
            aria-label={done ? '标记为未完成' : '标记为已完成'}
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
        <button type="button" className="calendar-agenda-main" onClick={() => openEdit(item)}>
          <span className="calendar-agenda-title">
            {item.title}
            {item.kind === 'todo' && <span className="calendar-tag todo">待办</span>}
            {repeating && (
              <span className="calendar-tag repeat">
                <Repeat size={10} /> 每 {formatRepeatInterval(item.repeat_interval_min)}
              </span>
            )}
          </span>
          <span className="calendar-agenda-meta">
            {item.start_at && (
              <span><Clock size={12} /> {formatItemTime(item)}</span>
            )}
            {item.location && (
              <span><MapPin size={12} /> {item.location}</span>
            )}
            {repeating && !done && item.remind_at && (
              <span><Bell size={12} /> 下次提醒 {formatRemindText(item.remind_at)}</span>
            )}
            {repeating && !done && !item.remind_at && (
              <span><Bell size={12} /> 重复提醒已结束</span>
            )}
            {!repeating && item.remind_at && (
              <span><Bell size={12} /> {formatRemindText(item.remind_at)}</span>
            )}
          </span>
          {item.notes && <span className="calendar-agenda-notes">{item.notes}</span>}
        </button>
      </div>
    )
  }

  const remindOptions = editor && editor.kind === 'event' && editor.allDay
    ? ALLDAY_REMIND_OPTIONS
    : TIMED_REMIND_OPTIONS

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
    const fmt = (ts: number) => `${new Date(ts).getMonth() + 1}月${new Date(ts).getDate()}日 ${formatHM(ts)}`
    return `从 ${fmt(startTs)} 开始，${endTs ? `到 ${fmt(endTs)} 结束，` : '不设结束时间，'}每 ${intervalText} 提醒一次，直到手动确认完成为止。`
  })()

  return (
    <div className="calendar-panel">
      <header className="inbox-main-head calendar-head">
        <button
          type="button"
          className="inbox-back-btn"
          aria-label="返回消息列表"
          onClick={onBack}
        >
          <ArrowLeft size={18} />
        </button>
        <div className="inbox-main-title">
          <span className="inbox-main-icon"><CalendarDays size={17} /></span>
          <div>
            <strong>日历 · 待办 · 行程</strong>
            <span>跨端同步 · 到点通过消息通知提醒</span>
          </div>
        </div>
        <Button
          type="primary"
          size="small"
          icon={<Plus size={15} />}
          onClick={() => openCreate()}
        >
          新建
        </Button>
      </header>

      <div className="calendar-body">
        <div className="calendar-grid-card">
          <div className="calendar-toolbar">
            <button
              type="button"
              className="calendar-nav-btn"
              aria-label="上个月"
              onClick={() => changeMonth(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <div className="calendar-month-label">
              {cursor.getFullYear()}年{cursor.getMonth() + 1}月
              {loading && <span className="calendar-syncing">同步中…</span>}
            </div>
            <button
              type="button"
              className="calendar-nav-btn"
              aria-label="下个月"
              onClick={() => changeMonth(1)}
            >
              <ChevronRight size={18} />
            </button>
            <button type="button" className="calendar-today-btn" onClick={goToday}>
              今天
            </button>
          </div>
          <div className="calendar-weekdays">
            {WEEKDAYS.map((name) => (
              <span key={name}>{name}</span>
            ))}
          </div>
          <div className="calendar-grid">
            {cells.map(({ date, key, inMonth }) => {
              const cellItems = itemsOnDay(items, key)
              const isToday = key === todayKey()
              const isSelected = key === selectedKey
              return (
                <button
                  key={key}
                  type="button"
                  className={`calendar-cell${inMonth ? '' : ' outside'}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}`}
                  onClick={() => setSelectedKey(key)}
                  onDoubleClick={() => openCreate(key)}
                >
                  <span className="calendar-day-num">{date.getDate()}</span>
                  <span className="calendar-cell-items">
                    {cellItems.slice(0, 2).map((item) => (
                      <span
                        key={item.id}
                        className={`calendar-chip${item.kind === 'todo' ? ' todo' : ''}${item.status === 'done' ? ' done' : ''}`}
                      >
                        {item.kind === 'event' && !item.all_day && item.start_at
                          ? `${formatHM(item.start_at)} `
                          : ''}
                        {item.title}
                      </span>
                    ))}
                    {cellItems.length > 2 && (
                      <span className="calendar-more">+{cellItems.length - 2}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="calendar-side">
          <section className="calendar-card">
            <div className="calendar-card-head">
              <strong>{selectedLabel}</strong>
              <Button
                size="small"
                type="text"
                icon={<Plus size={14} />}
                onClick={() => openCreate(selectedKey)}
              >
                添加
              </Button>
            </div>
            {dayItems.length === 0 ? (
              <div className="calendar-empty">这一天没有日程或待办</div>
            ) : (
              dayItems.map(renderAgendaItem)
            )}
          </section>

          <section className="calendar-card">
            <div className="calendar-card-head">
              <strong>
                待办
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
                新建待办
              </Button>
            </div>
            {openTodos.length === 0 ? (
              <div className="calendar-empty">暂无待办</div>
            ) : (
              openTodos.map(renderAgendaItem)
            )}
            {doneTodos.length > 0 && (
              <div className="calendar-done-block">
                <button
                  type="button"
                  className="calendar-done-toggle"
                  onClick={() => setShowDone((value) => !value)}
                >
                  {showDone ? '收起' : '展开'}已完成（{doneTodos.length}）
                </button>
                {showDone && doneTodos.map(renderAgendaItem)}
              </div>
            )}
          </section>
        </div>
      </div>

      <Modal
        open={editor !== null}
        title={editor?.id == null ? '新建日程 / 待办' : '编辑日程 / 待办'}
        onCancel={() => setEditor(null)}
        destroyOnHidden
        width={520}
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
                删除
              </Button>
            )}
            <span className="calendar-editor-spacer" />
            <Button onClick={() => setEditor(null)}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void submitEditor()}>
              保存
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
                日程
              </button>
              <button
                type="button"
                className={editor.kind === 'todo' ? 'active' : ''}
                onClick={() => changeEditorKind('todo')}
              >
                待办
              </button>
            </div>

            <label className="calendar-field">
              <span>标题</span>
              <Input
                value={editor.title}
                autoFocus
                maxLength={200}
                placeholder={editor.kind === 'event' ? '例如：团队会议' : '例如：交周报'}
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
                <span>全天</span>
              </label>
            )}

            <div className={`calendar-field-row${editor.kind === 'todo' && !editor.repeatEnabled ? ' single' : ''}`}>
              <label className="calendar-field">
                <span>
                  {editor.kind === 'todo'
                    ? (editor.repeatEnabled ? '开始时间' : '截止时间（可选）')
                    : '开始时间'}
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
              {(editor.kind === 'event' || (editor.kind === 'todo' && editor.repeatEnabled)) && (
                <label className="calendar-field">
                  <span>
                    {editor.kind === 'todo' ? '结束时间（可选，到此后不再提醒）' : '结束时间（可选）'}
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

            {editor.kind === 'todo' && (
              <div className="calendar-repeat-block">
                <label className="calendar-checkbox-line">
                  <input
                    type="checkbox"
                    checked={editor.repeatEnabled}
                    onChange={toggleEditorRepeat}
                  />
                  <span>重复提醒，直到手动标记完成</span>
                </label>
                {editor.repeatEnabled && (
                  <>
                    <div className="calendar-repeat-row">
                      <span>每隔</span>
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
                        <option value="minute">分钟</option>
                        <option value="hour">小时</option>
                        <option value="day">天</option>
                      </select>
                      <span>提醒一次</span>
                    </div>
                    {repeatSummary && (
                      <small className="calendar-hint calendar-repeat-summary">{repeatSummary}</small>
                    )}
                    <small className="calendar-hint">
                      首次提醒为开始时间；每次到点通过消息中心提醒，手动勾选完成后停止。
                    </small>
                  </>
                )}
              </div>
            )}

            {!(editor.kind === 'todo' && editor.repeatEnabled) && (
              <label className="calendar-field">
                <span>提醒</span>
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
                  <small className="calendar-hint">设置截止时间后可以选择提醒</small>
                )}
                {editor.remindMode !== 'none' && (
                  <small className="calendar-hint">
                    到点后会通过消息中心发送提醒（应用内提示 + 手机系统通知）
                  </small>
                )}
              </label>
            )}

            {editor.kind === 'event' && (
              <label className="calendar-field">
                <span>地点（可选）</span>
                <Input
                  value={editor.location}
                  maxLength={300}
                  placeholder="例如：会议室 / 线上"
                  onChange={(event) => updateEditor({ location: event.target.value })}
                />
              </label>
            )}

            <label className="calendar-field">
              <span>备注（可选）</span>
              <Input.TextArea
                value={editor.notes}
                rows={3}
                maxLength={5000}
                placeholder="补充说明…"
                onChange={(event) => updateEditor({ notes: event.target.value })}
              />
            </label>
          </div>
        )}
      </Modal>
    </div>
  )
}
