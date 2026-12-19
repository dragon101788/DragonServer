import { useEffect, useRef } from 'react'
import { App as AntdApp } from 'antd'
import { useAgentSocket } from '../chat/useAgentSocket'
import { playTurnSound, readTurnSound } from '../chat/notify'
import { useAuthStore } from '../stores/auth'
import { calendarApi, type CalendarEventBody, type CalendarJournalEventBody } from '../calendar/api'
import { openCalendarPanel, useCalendarStore } from '../calendar/store'
import { inboxApi, type InboxEventBody, type InboxMessage, type InboxThread } from './api'
import { openInboxThread, useInboxStore } from './store'
import i18n from '../i18n'

interface ClientUpdateDetailPayload {
  update_kind: string
  version: string
  built_at: number
  notes: string[]
}

const processedClientUpdates = new Set<number>()

function parseClientUpdatePayload(payload: unknown): ClientUpdateDetailPayload | null {
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>
  if (data.action !== 'client_update') return null
  return {
    update_kind: typeof data.update_kind === 'string' ? data.update_kind : '',
    version: typeof data.version === 'string' ? data.version : '',
    built_at: typeof data.built_at === 'number' ? data.built_at : 0,
    notes: Array.isArray(data.notes)
      ? data.notes.map((item) => String(item ?? '')).filter(Boolean)
      : [],
  }
}

/** 把客户端更新通知交给 UiUpdateNotifier，并标记消息已读；重复消息返回 null。 */
function dispatchClientUpdate(
  message: InboxMessage,
  thread?: InboxThread | null,
): { detail: ClientUpdateDetailPayload; threadId: string; thread?: InboxThread | null } | null {
  const detail = parseClientUpdatePayload(message.payload)
  if (!detail) return null
  if (processedClientUpdates.has(message.id)) return null
  processedClientUpdates.add(message.id)
  try {
    window.dispatchEvent(new CustomEvent('dragon:client-update', { detail }))
  } catch {
    /* 忽略 */
  }
  const threadId = message.thread_id
  // 更新通知处理完即标记已读，避免热更新后消息列表残留未读。
  void inboxApi
    .read(threadId, message.seq)
    .then((result) => {
      if (result?.thread) useInboxStore.getState().applyThread(result.thread)
    })
    .catch(() => {})
  return { detail, threadId, thread }
}

/** 处理离线期间收到的客户端更新通知：打开/重连后扫描未读的更新会话。 */
function scanPendingClientUpdates() {
  const threads = useInboxStore.getState().threads
  for (const thread of threads) {
    if (!thread.id.startsWith('client-updates-') || !(thread.unread_count > 0)) continue
    const message = thread.last_message
    if (!message || message.thread_id !== thread.id) continue
    if (!parseClientUpdatePayload(message.payload)) continue
    const result = dispatchClientUpdate(message, thread)
    if (result && result.detail.update_kind !== 'ui') {
      showClientUpdateBackgroundNotice(result.detail, result.threadId, thread, message)
    }
  }
}

function showClientUpdateBackgroundNotice(
  detail: ClientUpdateDetailPayload,
  threadId: string,
  thread?: InboxThread | null,
  message?: InboxMessage,
) {
  if (!document.hidden || detail.update_kind === 'ui') return
  const android = typeof window !== 'undefined' ? window.DragonAndroid : undefined
  if (android && typeof android.showInboxNotification === 'function' && message) {
    android.showInboxNotification(
      threadId,
      thread?.title || i18n.t('客户端更新'),
      message.body || '',
      message.kind,
      message.id,
    )
  } else if (typeof window.dragonDesktop?.notify === 'function') {
    void window.dragonDesktop.notify({
      title: detail.version
        ? i18n.t('发现客户端新版本 {{version}}', { version: detail.version })
        : i18n.t('发现客户端新版本'),
      body: i18n.t('打开应用选择是否立即更新'),
    })
  }
}

/**
 * 全局消息中心订阅：
 * - 复用 8805 Agent WebSocket 接收 msg_event，更新未读/会话列表；
 * - 应用在后台时通过安卓原生通知提示（含通知栏直接回复）；
 * - 应用在前台且未查看该会话时弹应用内通知。
 */
export default function InboxNotifier() {
  const { notification } = AntdApp.useApp()
  const token = useAuthStore((state) => state.token)
  const username = useAuthStore((state) => state.username)
  const lastCalendarItemRef = useRef<number | null>(null)

  useEffect(() => {
    if (!token) return
    void useInboxStore.getState().refresh().then(scanPendingClientUpdates)
    void useCalendarStore.getState().refresh()
  }, [token])

  useEffect(() => {
    const open = (threadId?: string | null) => {
      if (threadId && threadId.startsWith('calendar-reminders-')) {
        openCalendarPanel(lastCalendarItemRef.current)
        return 'ok'
      }
      openInboxThread(threadId)
      return 'ok'
    }
    window.__dragonOpenInbox = open
    // 安卓通知栏直接回复：question 走 answer，其余按普通消息发送。
    window.__dragonInboxReply = async (
      threadId: string,
      messageId: number,
      kind: string,
      text: string,
    ) => {
      try {
        if (kind === 'question' && messageId) {
          await inboxApi.answer(threadId, messageId, text)
        } else {
          await inboxApi.send(threadId, text)
        }
        await useInboxStore.getState().refresh()
        return true
      } catch {
        return false
      }
    }
    // 安卓日历提醒通知快捷操作：完成 / 稍后提醒。
    window.__dragonCalendarAction = async (itemId: number, action: string) => {
      try {
        if (!itemId || !action) return false
        if (action === 'done') {
          const result = await calendarApi.update(itemId, { status: 'done' })
          useCalendarStore.getState().applyEvent({ action: 'updated', item: result.item })
        } else if (action.startsWith('snooze:')) {
          const minutes = Number(action.slice('snooze:'.length)) || 10
          const result = await calendarApi.snooze(itemId, minutes)
          useCalendarStore.getState().applyEvent({ action: 'updated', item: result.item })
        } else {
          return false
        }
        return true
      } catch {
        return false
      }
    }
    return () => {
      if (window.__dragonOpenInbox === open) delete window.__dragonOpenInbox
      delete window.__dragonInboxReply
      delete window.__dragonCalendarAction
    }
  }, [])

  const { connected } = useAgentSocket((tag, body) => {
    if (tag === 'cal_event') {
      useCalendarStore.getState().applyEvent(body as unknown as CalendarEventBody)
      return
    }
    if (tag === 'cal_journal') {
      useCalendarStore.getState().applyJournalEvent(body as unknown as CalendarJournalEventBody)
      return
    }
    if (tag !== 'msg_event') return
    const event = body as unknown as InboxEventBody
    useInboxStore.getState().applyEvent(event)
    try {
      window.dispatchEvent(new CustomEvent('dragon:inbox-event', { detail: event }))
    } catch {
      /* 忽略 */
    }
    const message = event.message as InboxMessage | undefined
    if (event.action !== 'message' || !message) return
    if (message.sender_type === 'user' && message.sender_id === username) return
    const payload = (message.payload || {}) as Record<string, unknown>
    const thread = (event.thread as InboxThread | null | undefined)
      || useInboxStore.getState().threads.find((item) => item.id === event.thread_id)
    const threadId = event.thread_id || thread?.id || message.thread_id

    // 客户端更新通知（界面热更新 / 客户端大更新）：交给 UiUpdateNotifier 处理，
    // 热更新自动执行；大更新由用户选择是否立即更新。
    if (payload.action === 'client_update') {
      const result = dispatchClientUpdate(message, thread)
      if (result) {
        showClientUpdateBackgroundNotice(result.detail, result.threadId, thread, message)
      }
      return
    }

    let title = thread?.title || ''
    if (!title && thread?.type === 'direct') {
      const other = (thread.participants || []).find((item) => item.username !== username)
      title = other?.username || i18n.t('私信')
    }
    if (!title) title = i18n.t('新消息')
    const text = message.body || ''

    const activeThread = useInboxStore.getState().activeThreadId
    const viewing = activeThread === threadId && !document.hidden
    if (viewing) return

    const isCalendarReminder = payload.action === 'open_calendar'
    const calendarItemId = typeof payload.calendar_item_id === 'number'
      ? payload.calendar_item_id
      : null
    if (isCalendarReminder && calendarItemId != null) {
      lastCalendarItemRef.current = calendarItemId
    }

    const android = typeof window !== 'undefined' ? window.DragonAndroid : undefined
    if (document.hidden && android) {
      try {
        if (
          isCalendarReminder
          && calendarItemId != null
          && typeof android.showCalendarReminderNotification === 'function'
        ) {
          android.showCalendarReminderNotification(
            threadId,
            title,
            text,
            calendarItemId,
            payload.calendar_kind === 'todo',
          )
        } else if (typeof android.showInboxNotification === 'function') {
          android.showInboxNotification(
            threadId,
            title,
            text,
            message.kind,
            message.id,
          )
        }
      } catch {
        /* 原生通知失败时退回页面内提示 */
      }
    } else {
      if (readTurnSound()) playTurnSound()
      notification.open({
        message: title,
        description: text.length > 120 ? `${text.slice(0, 120)}…` : text,
        duration: message.kind === 'question' || message.kind === 'alert' ? 0 : 6,
        onClick: () => {
          if (isCalendarReminder) {
            openCalendarPanel(calendarItemId)
          } else {
            openInboxThread(threadId)
          }
        },
      })
    }
  })

  // WebSocket 重连后补拉一次日历数据与消息列表，并处理断线期间的客户端更新通知。
  useEffect(() => {
    if (!connected) return
    if (useCalendarStore.getState().loaded) {
      void useCalendarStore.getState().refresh()
    }
    void useInboxStore.getState().refresh().then(scanPendingClientUpdates)
  }, [connected])

  return null
}
