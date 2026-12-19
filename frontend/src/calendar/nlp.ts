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
  if (!/[一-鿿]/.test(text) && /[a-zA-Z]/.test(text)) {
    return parseEnglishQuickAdd(text, baseKey)
  }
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

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
}

const WEEKDAY_NAMES: Record<string, number> = {
  monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5,
  saturday: 6, sat: 6, sunday: 7, sun: 7,
}

function unitMinutes(unit: string): number {
  const value = unit.toLowerCase()
  if (value.startsWith('d')) return 1440
  if (value.startsWith('h')) return 60
  return 1
}

function parseEnglishQuickAdd(
  text: string,
  baseKey: string,
): QuickParseResult {
  let rest = ` ${text.trim().toLowerCase()} `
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

  const hasReminderWord = /\b(remind|reminder|notify|remember)\b/.test(rest)
  if (/\b(todo|task)\b/.test(rest)) {
    kind = 'todo'
  }

  // 1) Repeat rules
  const intervalMatch = /\bevery\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|days?)\b/.exec(rest)
  if (intervalMatch) {
    repeatEnabled = true
    kind = 'todo'
    repeatEvery = intervalMatch[1]
    const unit = intervalMatch[2]
    repeatUnit = unit.startsWith('h') ? 'hour' : unit.startsWith('d') ? 'day' : 'minute'
    rest = rest.replace(intervalMatch[0], ' ')
    matched = true
  } else if (/\b(every\s+day|daily)\b/.test(rest)) {
    rest = rest.replace(/\b(every\s+day|daily)\b/, ' ')
    matched = true
    if (hasReminderWord) {
      repeatEnabled = true
      kind = 'todo'
      repeatEvery = '1'
      repeatUnit = 'day'
    } else {
      repeatRule = 'daily'
    }
  } else if (/\b(every\s+week|weekly)\b/.test(rest)) {
    rest = rest.replace(/\b(every\s+week|weekly)\b/, ' ')
    matched = true
    repeatRule = 'weekly'
    const onDay = /\bon\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/.exec(rest)
    if (onDay) {
      rest = rest.replace(onDay[0], ' ')
      const target = WEEKDAY_NAMES[onDay[1]] ?? 1
      const baseDate = keyToDate(baseKey)
      const current = baseDate.getDay() === 0 ? 7 : baseDate.getDay()
      const diff = (target - current + 7) % 7
      dateKey = addDaysKey(baseKey, diff)
      dateSpecified = true
    }
  } else if (/\b(every\s+month|monthly)\b/.test(rest)) {
    rest = rest.replace(/\b(every\s+month|monthly)\b/, ' ')
    repeatRule = 'monthly'
    matched = true
  }

  // 2) Reminder
  const beforeMatch = /(?:remind(?:\s+me)?\s+)?(\d+)\s*(minutes?|mins?|hours?|hrs?|days?)\s*(?:before|early)/.exec(rest)
  if (beforeMatch) {
    const value = Number(beforeMatch[1])
    remindBeforeMin = value * unitMinutes(beforeMatch[2])
    rest = rest.replace(beforeMatch[0], ' ')
    matched = true
  }
  if (/\b(on time|at the time|remind(?:\s+me)?|reminder|notify(?:\s+me)?|remember)\b/.test(rest)) {
    if (remindBeforeMin === null) remindExact = true
    rest = rest.replace(/\b(on time|at the time|remind(?:\s+me)?|reminder|notify(?:\s+me)?|remember)\b/g, ' ')
    matched = true
  }

  // 3) Duration
  const durationMatch = /\b(?:for\s+)?(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b(?:\s*long)?/.exec(rest)
  if (durationMatch) {
    durationMin = Math.max(1, Math.round(Number(durationMatch[1]) * unitMinutes(durationMatch[2])))
    rest = rest.replace(durationMatch[0], ' ')
    matched = true
  }

  // 4) Date
  const relativeDays: [RegExp, number][] = [
    [/\bday\s+after\s+tomorrow\b/, 2],
    [/\btomorrow\b/, 1],
    [/\b(today|tonight)\b/, 0],
  ]
  for (const [regex, offset] of relativeDays) {
    if (regex.test(rest)) {
      rest = rest.replace(regex, ' ')
      dateKey = addDaysKey(baseKey, offset)
      dateSpecified = true
      matched = true
      break
    }
  }
  if (!dateSpecified) {
    const isoDate = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(rest)
    if (isoDate) {
      rest = rest.replace(isoDate[0], ' ')
      dateKey = `${isoDate[1]}-${pad2(Number(isoDate[2]))}-${pad2(Number(isoDate[3]))}`
      dateSpecified = true
      matched = true
    } else {
      const monthDay = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/.exec(rest)
      const dayMonth = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/.exec(rest)
      if (monthDay || dayMonth) {
        const month = Number(MONTH_NAMES[(monthDay ? monthDay[1] : dayMonth![2])])
        const day = Number(monthDay ? monthDay[2] : dayMonth![1])
        rest = rest.replace((monthDay ?? dayMonth)![0], ' ')
        const baseYear = keyToDate(baseKey).getFullYear()
        dateKey = `${baseYear}-${pad2(month)}-${pad2(day)}`
        dateSpecified = true
        matched = true
      }
    }
  }
  if (!dateSpecified) {
    const weekdayMatch = /\b(?:(next|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/.exec(rest)
    if (weekdayMatch) {
      rest = rest.replace(weekdayMatch[0], ' ')
      const target = WEEKDAY_NAMES[weekdayMatch[2]]
      const baseDate = keyToDate(baseKey)
      const current = baseDate.getDay() === 0 ? 7 : baseDate.getDay()
      let diff = (target - current + 7) % 7
      if (weekdayMatch[1] === 'next') diff += 7
      dateKey = addDaysKey(baseKey, diff)
      dateSpecified = true
      matched = true
    }
  }

  // 5) Time
  const ampmTime = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/.exec(rest)
  const colonTime = /\b(?:at\s+)?(\d{1,2}):(\d{2})\b/.exec(rest)
  const atTime = /\bat\s+(\d{1,2})\b/.exec(rest)
  if (ampmTime) {
    let h = Number(ampmTime[1])
    const m = Number(ampmTime[2] || 0)
    if (ampmTime[3] === 'pm' && h < 12) h += 12
    if (ampmTime[3] === 'am' && h === 12) h = 0
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h
      minute = m
      rest = rest.replace(ampmTime[0], ' ')
      matched = true
    }
  } else if (colonTime) {
    const h = Number(colonTime[1])
    const m = Number(colonTime[2])
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h
      minute = m
      rest = rest.replace(colonTime[0], ' ')
      matched = true
    }
  } else if (/\bnoon\b/.test(rest)) {
    rest = rest.replace(/\bnoon\b/, ' ')
    hour = 12
    minute = 0
    matched = true
  } else if (/\bmidnight\b/.test(rest)) {
    rest = rest.replace(/\bmidnight\b/, ' ')
    hour = 0
    minute = 0
    matched = true
  } else if (atTime) {
    const h = Number(atTime[1])
    if (h >= 0 && h <= 23) {
      hour = h
      minute = 0
      rest = rest.replace(atTime[0], ' ')
      matched = true
    }
  }

  // 6) All day
  if (/\ball[\s-]?day\b/.test(rest)) {
    rest = rest.replace(/\ball[\s-]?day\b/, ' ')
    allDay = true
    matched = true
  }

  // 7) Title cleanup (preserve original capitalization)
  const monthPattern = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?'
  const title = text.trim()
    .replace(/\b(?:every\s+\d+\s+(?:minutes?|mins?|hours?|hrs?|days?)|every\s+day|daily|every\s+week|weekly|every\s+month|monthly)\b/gi, ' ')
    .replace(new RegExp(`\\b(?:remind(?:\\s+me)?\\s+)?\\d+\\s*(?:minutes?|mins?|hours?|hrs?|days?)\\s*(?:before|early)\\b`, 'gi'), ' ')
    .replace(/\b(on time|at the time|remind(?:\s+me)?|reminder|notify(?:\s+me)?|remember)\b/gi, ' ')
    .replace(/\b(?:for\s+)?\d+(?:\.\d+)?\s*(?:(hours?|hrs?|minutes?|mins?)\b)(?:\s*long)?/gi, ' ')
    .replace(/\b(day\s+after\s+tomorrow|tomorrow|today|tonight)\b/gi, ' ')
    .replace(new RegExp(`\\b(?:(?:next|this)\\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:${monthPattern})\\s+\\d{1,2}(?:st|nd|rd|th)?\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${monthPattern})\\b`, 'gi'), ' ')
    .replace(/\b(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, ' ')
    .replace(/\b(?:at\s+)?\d{1,2}:\d{2}\b/gi, ' ')
    .replace(/\bat\s+\d{1,2}\b/gi, ' ')
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}\b/g, ' ')
    .replace(/\b(noon|midnight|all[\s-]?day|todo|task|on|for)\b/gi, ' ')
    .replace(/[,.;:!?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || text.trim()

  // 8) Start / end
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

  // 9) Reminder mode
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
