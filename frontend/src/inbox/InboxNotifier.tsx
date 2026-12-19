import { useEffect, useRef } from 'react'
import { App as AntdApp } from 'antd'
import { useAgentSocket } from '../chat/useAgentSocket'
import { playTurnSound, readTurnSound } from '../chat/notify'
import { useAuthStore } from '../stores/auth'
import { calendarApi, type CalendarEventBody } from '../calendar/api'
import { openCalendarPanel, useCalendarStore } from '../calendar/store'
import { inboxApi, type InboxEventBody, type InboxMessage, type InboxThread } from './api'
import { openInboxThread, useInboxStore } from './store'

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
    void useInboxStore.getState().refresh()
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
    const isCalendarReminder = payload.action === 'open_calendar'
    const calendarItemId = typeof payload.calendar_item_id === 'number'
      ? payload.calendar_item_id
      : null
    if (isCalendarReminder && calendarItemId != null) {
      lastCalendarItemRef.current = calendarItemId
    }
    const thread = (event.thread as InboxThread | null | undefined)
      || useInboxStore.getState().threads.find((item) => item.id === event.thread_id)
    const threadId = event.thread_id || thread?.id || message.thread_id
    let title = thread?.title || ''
    if (!title && thread?.type === 'direct') {
      const other = (thread.participants || []).find((item) => item.username !== username)
      title = other?.username || '私信'
    }
    if (!title) title = '新消息'
    const text = message.body || ''

    const activeThread = useInboxStore.getState().activeThreadId
    const viewing = activeThread === threadId && !document.hidden
    if (viewing) return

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

  // WebSocket 重连后补拉一次日历数据，避免断线期间漏掉同步事件。
  useEffect(() => {
    if (!connected) return
    if (useCalendarStore.getState().loaded) {
      void useCalendarStore.getState().refresh()
    }
  }, [connected])

  return null
}
