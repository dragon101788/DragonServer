/** 日历快速添加：从自然语言中解析日期、时间、提醒与重复规则。 */

export type RepeatUnit = 'minute' | 'hour' | 'day'
export type EventRepeatRule = '' | 'daily' | 'weekly' | 'monthly'

export interface QuickParseResult {
  kind: 'event' | 'todo'
  title: string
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
  matched: boolean
}

const DAY_MS = 86_400_000

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function dateKeyOf(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function keyToDate(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year || 1970, (month || 1) - 1, day || 1)
}

function formatDateInput(ts: number): string {
  const date = new Date(ts)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function addDaysKey(key: string, days: number): string {
  const date = keyToDate(key)
  date.setDate(date.getDate() + days)
  return dateKeyOf(date)
}

/** 删除 rest 中匹配到的片段并返回是否命中。 */
function cut(rest: string, regex: RegExp): { rest: string; match: RegExpExecArray | null } {
  const match = regex.exec(rest)
  if (!match) return { rest, match: null }
  const next = rest.slice(0, match.index) + ' ' + rest.slice(match.index + match[0].length)
  return { rest: next, match }
}

const WEEKDAY_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
}

/**
 * 解析快速输入。
 * @param text 用户输入
 * @param baseKey 没有指定日期时使用的基准日期（YYYY-MM-DD）
 * @param now 当前时间（便于测试）
 */
export function parseQuickAdd(
  text: string,
  baseKey: string,
  now: Date = new Date(),
): QuickParseResult {
  let rest = ` ${text.trim()} `
  let dateKey = baseKey
  let dateSpecified = false
  let hour: number | null = null
  let minute = 0
  let allDay = false
  let remindBeforeMin: number | null = null
  let remindExact = false
  let durationMin: number | null = null
  let repeatEnabled = false
  let repeatEvery = '30'
  let repeatUnit: RepeatUnit = 'minute'
  let repeatRule: EventRepeatRule = ''
  let kind: 'event' | 'todo' = 'event'
  let matched = false

  const hasReminderWord = /提醒|记得|别忘|待办/.test(rest)
  if (/待办|记得|别忘/.test(rest)) {
    kind = 'todo'
  }

  // 1) 重复规则
  const intervalMatch = /每\s*隔?\s*(\d+)\s*(分钟|小时|天)/.exec(rest)
  if (intervalMatch) {
    repeatEnabled = true
    kind = 'todo'
    repeatEvery = intervalMatch[1]
    repeatUnit = intervalMatch[2] === '小时' ? 'hour' : intervalMatch[2] === '天' ? 'day' : 'minute'
    rest = rest.replace(intervalMatch[0], ' ')
    matched = true
  } else {
    const dayRepeat = cut(rest, /\s*(每天|每日)\s*/)
    if (dayRepeat.match) {
      rest = dayRepeat.rest
      matched = true
      if (hasReminderWord) {
        repeatEnabled = true
        kind = 'todo'
        repeatEvery = '1'
        repeatUnit = 'day'
      } else {
        repeatRule = 'daily'
      }
    } else {
      const weekRepeat = cut(
        rest,
        /\s*每\s*(?:周|星期|礼拜)\s*([一二三四五六日天])?\s*/,
      )
      if (weekRepeat.match) {
        rest = weekRepeat.rest
        matched = true
        repeatRule = 'weekly'
        const weekday = weekRepeat.match[1] ? WEEKDAY_MAP[weekRepeat.match[1]] : null
        if (weekday) {
          const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
          const current = today.getDay() === 0 ? 7 : today.getDay()
          const diff = (weekday - current + 7) % 7
          dateKey = addDaysKey(dateKeyOf(today), diff)
          dateSpecified = true
        }
      } else {
        const monthRepeat = cut(rest, /\s*每\s*个?\s*月\s*/)
        if (monthRepeat.match) {
          rest = monthRepeat.rest
          repeatRule = 'monthly'
          matched = true
        }
      }
    }
  }

  // 2) 提醒
  const beforeMatch = /提前\s*(\d+)\s*(分钟|小时|天)\s*(?:提醒(?:我)?)?/.exec(rest)
  if (beforeMatch) {
    const value = Number(beforeMatch[1])
    const factor = beforeMatch[2] === '天' ? 1440 : beforeMatch[2] === '小时' ? 60 : 1
    remindBeforeMin = value * factor
    rest = rest.replace(beforeMatch[0], ' ')
    matched = true
  } else if (/准时|到点/.test(rest)) {
    rest = rest.replace(/准时|到点/g, ' ')
    remindExact = true
    matched = true
  }
  if (/提醒(?:我)?|通知(?:我)?/.test(rest)) {
    if (remindBeforeMin === null) remindExact = true
    rest = rest.replace(/提醒(?:我)?|通知(?:我)?/g, ' ')
    matched = true
  }

  // 3) 时长
  const hourDuration = /持续?\s*(\d+(?:\.\d+)?)\s*(?:个)?小时|(\d+(?:\.\d+)?)\s*(?:个)?小时(?:的)?/.exec(rest)
  if (hourDuration) {
    const raw = hourDuration[1] || hourDuration[2]
    durationMin = Math.max(1, Math.round(Number(raw) * 60))
    rest = rest.replace(hourDuration[0], ' ')
    matched = true
  } else {
    const minDuration = /持续?\s*(\d+)\s*分钟/.exec(rest)
    if (minDuration) {
      durationMin = Math.max(1, Number(minDuration[1]))
      rest = rest.replace(minDuration[0], ' ')
      matched = true
    }
  }

  // 4) 日期
  let dateFound = false
  const relativeDays: [RegExp, number][] = [
    [/大后天/, 3],
    [/后天/, 2],
    [/明天|明日/, 1],
    [/今天|今日/, 0],
  ]
  for (const [regex, offset] of relativeDays) {
    const res = cut(rest, regex)
    if (res.match) {
      rest = res.rest
      dateKey = addDaysKey(baseKey, offset)
      dateSpecified = true
      dateFound = true
      matched = true
      break
    }
  }
  if (!dateFound) {
    const isoDate = cut(rest, /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
    if (isoDate.match) {
      const year = Number(isoDate.match[1])
      const month = Number(isoDate.match[2])
      const day = Number(isoDate.match[3])
      rest = isoDate.rest
      dateKey = `${year}-${pad2(month)}-${pad2(day)}`
      dateSpecified = true
      dateFound = true
      matched = true
    } else {
      const cnDate = cut(rest, /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/)
      if (cnDate.match) {
        const baseYear = keyToDate(baseKey).getFullYear()
        const month = Number(cnDate.match[1])
        const day = Number(cnDate.match[2])
        rest = cnDate.rest
        dateKey = `${baseYear}-${pad2(month)}-${pad2(day)}`
        dateSpecified = true
        dateFound = true
        matched = true
      } else {
        const slashDate = cut(rest, /(\d{1,2})\/(\d{1,2})/)
        if (slashDate.match) {
          const baseYear = keyToDate(baseKey).getFullYear()
          rest = slashDate.rest
          dateKey = `${baseYear}-${pad2(Number(slashDate.match[1]))}-${pad2(Number(slashDate.match[2]))}`
          dateSpecified = true
          dateFound = true
          matched = true
        }
      }
    }
  }
  if (!dateFound) {
    const weekdayMatch = cut(rest, /(下下|下|本|这)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天])/)
    if (weekdayMatch.match) {
      rest = weekdayMatch.rest
      const prefix = weekdayMatch.match[1] || ''
      const target = WEEKDAY_MAP[weekdayMatch.match[2]]
      const baseDate = keyToDate(baseKey)
      const current = baseDate.getDay() === 0 ? 7 : baseDate.getDay()
      let diff = (target - current + 7) % 7
      if (prefix === '下') diff += 7
      if (prefix === '下下') diff += 14
      dateKey = addDaysKey(baseKey, diff)
      dateSpecified = true
      matched = true
    }
  }

  // 5) 时间
  const periodList = '凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚'
  const colonTime = new RegExp(
    `(${periodList})?\\s*(\\d{1,2})\\s*[:：]\\s*(\\d{2})`,
  ).exec(rest)
  const cnTime = new RegExp(
    `(${periodList})?\\s*(\\d{1,2})\\s*[点时]\\s*(半|\\d{1,2}\\s*分?)?`,
  ).exec(rest)
  const timeMatch = colonTime && (!cnTime || colonTime.index <= cnTime.index)
    ? { match: colonTime, cn: false }
    : cnTime ? { match: cnTime, cn: true } : null
  if (timeMatch) {
    const match = timeMatch.match
    const period = match[1] || ''
    let h = Number(match[2])
    let m = 0
    if (timeMatch.cn) {
      const tail = match[3] || ''
      if (tail === '半') m = 30
      else if (tail) m = Number(tail.replace(/\D/g, '')) || 0
    } else {
      m = Number(match[3])
    }
    if (period === '下午' || period === '傍晚' || period === '晚上' || period === '夜里') {
      if (h < 12) h += 12
    } else if (period === '中午') {
      if (h >= 1 && h <= 5) h += 12
    } else if (period === '凌晨') {
      if (h === 12) h = 0
    } else if (period === '今晚') {
      if (h < 12) h += 12
      if (!dateSpecified) {
        dateKey = addDaysKey(baseKey, 0)
        dateSpecified = true
      }
    }
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h
      minute = m
      rest = rest.replace(match[0], ' ')
      matched = true
    }
  }

  // 6) 全天
  const allDayMatch = cut(rest, /全天/)
  if (allDayMatch.match) {
    rest = allDayMatch.rest
    allDay = true
    matched = true
  }

  // 7) 标题清理
  let title = rest
    .replace(/提醒我|记得|别忘记?|待办/g, ' ')
    .replace(/[，,。;；:：!！]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!title) title = text.trim()

  // 8) 组装时间
  let startValue = ''
  let endValue = ''
  if (hour !== null) {
    if (!dateSpecified) dateKey = baseKey
    startValue = `${dateKey}T${pad2(hour)}:${pad2(minute)}`
    allDay = false
  } else if (dateSpecified) {
    if (kind === 'todo') {
      startValue = `${dateKey}T09:00`
    } else {
      allDay = true
      startValue = dateKey
    }
  }

  if (kind === 'event' && startValue) {
    if (allDay) {
      endValue = ''
    } else {
      const startTs = keyToDate(startValue.slice(0, 10)).getTime() +
        (Number(startValue.slice(11, 13)) * 60 + Number(startValue.slice(14, 16))) * 60_000
      const duration = durationMin ?? 60
      endValue = formatDateInput(startTs + duration * 60_000)
    }
  }

  // 9) 提醒模式
  let remindMode = 'none'
  let customRemindValue = ''
  if (remindBeforeMin !== null || remindExact) {
    if (kind === 'todo' && repeatEnabled) {
      remindMode = 'none'
    } else if (!startValue) {
      remindMode = 'at'
    } else if (allDay && kind === 'event') {
      const day = keyToDate(startValue.slice(0, 10))
      if (remindExact || remindBeforeMin === 0) {
        remindMode = 'at'
      } else if (remindBeforeMin === 1440) {
        remindMode = '1440'
      } else if (remindBeforeMin === 4320) {
        remindMode = '4320'
      } else {
        day.setHours(9, 0, 0, 0)
        const target = day.getTime() - (remindBeforeMin ?? 0) * 60_000
        remindMode = 'custom'
        customRemindValue = formatDateInput(target)
      }
    } else {
      const minutes = remindExact ? 0 : (remindBeforeMin as number)
      if (minutes === 0) remindMode = 'at'
      else if ([5, 15, 60, 1440].includes(minutes)) remindMode = String(minutes)
      else {
        const startTs = keyToDate(startValue.slice(0, 10)).getTime() +
          (Number(startValue.slice(11, 13)) * 60 + Number(startValue.slice(14, 16))) * 60_000
        remindMode = 'custom'
        customRemindValue = formatDateInput(startTs - minutes * 60_000)
      }
    }
  }

  return {
    kind: repeatRule && kind !== 'todo' ? 'event' : kind,
    title,
    allDay,
    startValue,
    endValue,
    remindMode,
    customRemindValue,
    repeatEnabled,
    repeatEvery,
    repeatUnit,
    repeatRule,
    repeatUntil: '',
    matched,
  }
}

export const QUICK_ADD_DAY_MS = DAY_MS
