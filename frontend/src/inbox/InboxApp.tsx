import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button, Input, Modal, Spin, Tag, Tooltip } from 'antd'
import {
  ArrowLeft,
  Bell,
  Bot,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronUp,
  Inbox,
  MessageSquareText,
  Plus,
  RefreshCw,
  Send,
  Server,
  User,
} from 'lucide-react'
import {
  inboxApi,
  type InboxEventBody,
  type InboxMessage,
  type InboxThread,
  type InboxUser,
} from './api'
import { useInboxStore } from './store'
import { useAuthStore } from '../stores/auth'
import CalendarPanel from '../calendar/CalendarPanel'
import { calendarApi, type CalendarItem } from '../calendar/api'
import { openCalendarPanel, useCalendarStore } from '../calendar/store'
import i18n from '../i18n'
import './inbox.css'

function formatTime(ts?: number | null): string {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  if (sameDay) return `${hh}:${mm}`
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`
}

function directPeer(thread: InboxThread, currentUsername: string | null): string {
  if (!currentUsername) return ''
  const other = (thread.participants || []).find(
    (item) => item.username !== currentUsername,
  )
  return other?.username || ''
}

function displayTitle(
  thread: InboxThread,
  currentUsername: string | null = null,
  nicknameOf: (username: string) => string = (name) => name,
): string {
  if (thread.title) return thread.title
  if (thread.type === 'direct') {
    const peer = directPeer(thread, currentUsername)
    return peer ? nicknameOf(peer) : i18n.t('私信')
  }
  if (thread.type === 'system') return i18n.t('系统通知')
  if (thread.type === 'task') return i18n.t('任务消息')
  return i18n.t('消息')
}

const THREAD_ICON: Record<string, React.ReactNode> = {
  task: <Bot size={16} />,
  assistant: <Bot size={16} />,
  system: <Server size={16} />,
  direct: <User size={16} />,
  group: <MessageSquareText size={16} />,
}

/** 侧栏日历入口上展示的今日数量与下一项摘要。 */
function calendarSidebarSummary(items: CalendarItem[]) {
  const now = Date.now()
  const current = new Date(now)
  const dayStart = new Date(
    current.getFullYear(), current.getMonth(), current.getDate(),
  ).getTime()
  const dayEnd = dayStart + 86_400_000
  let todayCount = 0
  let nextItem: CalendarItem | null = null
  let openTodos = 0
  const two = (value: number) => String(value).padStart(2, '0')
  for (const item of items) {
    if (item.kind === 'todo' && item.status === 'done') continue
    if (item.kind === 'todo') openTodos += 1
    if (item.start_at != null && item.start_at >= dayStart && item.start_at < dayEnd) {
      todayCount += 1
    }
    if (item.start_at != null && item.start_at >= now) {
      if (!nextItem || (nextItem.start_at as number) > item.start_at) nextItem = item
    }
  }
  let subtitle = i18n.t('暂无日程')
  if (nextItem && nextItem.start_at) {
    const date = new Date(nextItem.start_at)
    const timeText = nextItem.all_day
      ? i18n.t('全天')
      : `${two(date.getHours())}:${two(date.getMinutes())}`
    const datePrefix = nextItem.start_at < dayEnd
      ? ''
      : `${date.getMonth() + 1}/${date.getDate()} `
    subtitle = i18n.t('下一项：{{title}} · {{time}}', {
      title: nextItem.title,
      time: `${datePrefix}${timeText}`,
    })
  } else if (openTodos > 0) {
    subtitle = i18n.t('{{count}} 项待办', { count: openTodos })
  }
  return { todayCount, subtitle }
}

interface QuestionCardProps {
  message: InboxMessage
  onAnswer: (message: InboxMessage, text: string) => Promise<void>
}

function QuestionCard({ message, onAnswer }: QuestionCardProps) {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const pending = message.status === 'pending'
  const payload = (message.payload || {}) as {
    options?: unknown
    draft?: unknown
    title?: unknown
  }
  const options = Array.isArray(payload.options)
    ? payload.options.map((item) => String(item)).filter(Boolean)
    : []
  const draft = typeof payload.draft === 'string' ? payload.draft : ''

  const submit = async (value: string) => {
    const answer = value.trim()
    if (!answer || submitting) return
    setSubmitting(true)
    try {
      await onAnswer(message, answer)
      setText('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className={`inbox-question${pending ? '' : ' resolved'}`}>
      <div className="inbox-question-head">
        {pending ? (
          <span className="inbox-question-badge pending">{t('需要你回复')}</span>
        ) : (
          <span className="inbox-question-badge done">
            <CheckCircle2 size={13} /> {t('已处理')}
          </span>
        )}
        <span className="inbox-question-time">{formatTime(message.created_at)}</span>
      </div>
      {typeof payload.title === 'string' && payload.title && (
        <div className="inbox-question-subtitle">{payload.title}</div>
      )}
      <div className="inbox-question-body">{message.body}</div>
      {pending && (
        <div className="inbox-question-actions">
          {options.length > 0 && (
            <div className="inbox-question-options">
              {options.map((option) => (
                <Button
                  key={option}
                  size="small"
                  disabled={submitting}
                  onClick={() => void submit(option)}
                >
                  {option}
                </Button>
              ))}
            </div>
          )}
          {draft && (
            <button
              type="button"
              className="inbox-draft-hint"
              onClick={() => setText(draft)}
              title={t('点击填入建议回复')}
            >
              {t('建议：{{draft}}', { draft })}
            </button>
          )}
          <div className="inbox-question-input">
            <Input.TextArea
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('输入你的回答…')}
              autoSize={{ minRows: 1, maxRows: 4 }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submit(text)
                }
              }}
            />
            <Button
              type="primary"
              size="small"
              icon={<Send size={13} />}
              loading={submitting}
              onClick={() => void submit(text)}
            >
              {t('回答')}
            </Button>
          </div>
        </div>
      )}
      {!pending && message.resolved_by && (
        <div className="inbox-question-resolved-by">
          {t('{{name}} 已回复 · {{time}}', {
            name: message.resolved_by,
            time: formatTime(message.resolved_at),
          })}
        </div>
      )}
    </div>
  )
}

/** 日历提醒消息附带的快捷操作：完成、稍后提醒、打开日历。 */
function ReminderMessageActions({ message }: { message: InboxMessage }) {
  const { t } = useTranslation()
  const { message: toast } = AntdApp.useApp()
  const items = useCalendarStore((state) => state.items)
  const applyEvent = useCalendarStore((state) => state.applyEvent)
  const [busy, setBusy] = useState<string | null>(null)
  const payload = (message.payload || {}) as Record<string, unknown>
  const itemId = typeof payload.calendar_item_id === 'number'
    ? payload.calendar_item_id
    : null
  const item = itemId != null ? items.find((entry) => entry.id === itemId) : null
  const open = item && item.status !== 'done'

  const complete = async () => {
    if (!item || busy) return
    setBusy('done')
    try {
      const result = await calendarApi.update(item.id, { status: 'done' })
      applyEvent({ action: 'updated', item: result.item })
      toast.success(t('已标记完成'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('操作失败'))
    } finally {
      setBusy(null)
    }
  }

  const snooze = async (minutes: number) => {
    if (!item || busy) return
    setBusy(`snooze-${minutes}`)
    try {
      const result = await calendarApi.snooze(item.id, minutes)
      applyEvent({ action: 'updated', item: result.item })
      const timeText = minutes >= 60
        ? t('{{count}} 小时', { count: minutes / 60 })
        : t('{{count}} 分钟', { count: minutes })
      toast.success(t('已推迟 {{time}}', { time: timeText }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('操作失败'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="inbox-reminder-actions">
      {open && item.kind === 'todo' && (
        <Button
          size="small"
          type="primary"
          icon={<Check size={12} />}
          loading={busy === 'done'}
          onClick={() => void complete()}
        >
          {t('完成')}
        </Button>
      )}
      {open && (
        <>
          <Button
            size="small"
            icon={<Bell size={12} />}
            loading={busy === 'snooze-10'}
            onClick={() => void snooze(10)}
          >
            {t('稍后 10 分钟')}
          </Button>
          <Button
            size="small"
            icon={<Bell size={12} />}
            loading={busy === 'snooze-60'}
            onClick={() => void snooze(60)}
          >
            {t('稍后 1 小时')}
          </Button>
        </>
      )}
      {itemId != null && (
        <Button
          size="small"
          type="text"
          icon={<CalendarDays size={12} />}
          onClick={() => openCalendarPanel(itemId)}
        >
          {t('打开日历')}
        </Button>
      )}
    </div>
  )
}

export default function InboxApp() {
  const { t } = useTranslation()
  const { message: toast } = AntdApp.useApp()
  const username = useAuthStore((state) => state.username)
  const threads = useInboxStore((state) => state.threads)
  const loading = useInboxStore((state) => state.loading)
  const activeThreadId = useInboxStore((state) => state.activeThreadId)
  const selectThread = useInboxStore((state) => state.selectThread)
  const refresh = useInboxStore((state) => state.refresh)
  const applyThread = useInboxStore((state) => state.applyThread)

  const [messages, setMessages] = useState<InboxMessage[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [composer, setComposer] = useState('')
  const [sending, setSending] = useState(false)
  const [users, setUsers] = useState<InboxUser[]>([])
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [userQuery, setUserQuery] = useState('')
  const [usersLoading, setUsersLoading] = useState(false)
  const [creatingFor, setCreatingFor] = useState<string | null>(null)
  const [calendarView, setCalendarView] = useState(false)
  const calendarItems = useCalendarStore((state) => state.items)
  const calendarSummary = useMemo(
    () => calendarSidebarSummary(calendarItems),
    [calendarItems],
  )
  const scrollRef = useRef<HTMLDivElement>(null)
  const activeIdRef = useRef<string | null>(null)
  const currentThread = useMemo(
    () => threads.find((item) => item.id === activeThreadId) || null,
    [threads, activeThreadId],
  )
  const nicknameMap = useMemo(() => {
    const map: Record<string, string> = {}
    for (const item of users) map[item.username] = item.nickname || item.username
    return map
  }, [users])
  const nicknameOf = useCallback(
    (name: string) => nicknameMap[name] || name,
    [nicknameMap],
  )

  activeIdRef.current = activeThreadId

  const scrollToBottom = useCallback(() => {
    window.requestAnimationFrame(() => {
      const element = scrollRef.current
      if (element) element.scrollTop = element.scrollHeight
    })
  }, [])

  const markRead = useCallback(
    async (threadId: string, messagesList: InboxMessage[], thread?: InboxThread | null) => {
      const maxSeq = messagesList.length
        ? Math.max(...messagesList.map((item) => item.seq))
        : thread?.max_seq || 0
      if (!maxSeq) return
      const target = thread || useInboxStore.getState().threads.find((item) => item.id === threadId)
      if (target && target.last_read_seq >= maxSeq && target.unread_count === 0) return
      try {
        const result = await inboxApi.read(threadId, maxSeq)
        if (result.thread) applyThread(result.thread)
      } catch {
        /* 已读同步失败不影响浏览 */
      }
    },
    [applyThread],
  )

  const loadMessages = useCallback(
    async (threadId: string, options: { beforeSeq?: number; scroll?: boolean } = {}) => {
      if (!options.beforeSeq) setMessagesLoading(true)
      try {
        const result = await inboxApi.messages(threadId, options.beforeSeq, 50)
        if (activeIdRef.current !== threadId) return
        if (result.thread) applyThread(result.thread)
        if (options.beforeSeq) {
          setMessages((previous) => {
            const seen = new Set(previous.map((item) => item.id))
            const older = result.messages.filter((item) => !seen.has(item.id))
            return [...older, ...previous]
          })
        } else {
          setMessages(result.messages)
          setHasMore(Boolean(result.has_more))
          scrollToBottom()
          void markRead(threadId, result.messages, result.thread)
        }
      } catch {
        if (activeIdRef.current === threadId) {
          setMessages([])
          setHasMore(false)
        }
      } finally {
        if (activeIdRef.current === threadId) setMessagesLoading(false)
      }
    },
    [applyThread, markRead, scrollToBottom],
  )

  const loadUsers = useCallback(async () => {
    setUsersLoading(true)
    try {
      const result = await inboxApi.users()
      setUsers(result.users || [])
    } catch {
      /* 用户列表加载失败不影响消息浏览 */
    } finally {
      setUsersLoading(false)
    }
  }, [])

  // 初始加载会话列表与用户列表（用于显示昵称和发起私信）
  useEffect(() => {
    void refresh()
    void loadUsers()
    void useCalendarStore.getState().refresh()
    void useCalendarStore.getState().refreshJournals()
  }, [refresh, loadUsers])

  // 通知点击等外部请求打开消息页时，退出日历视图回到消息列表。
  useEffect(() => {
    const onOpenInbox = () => setCalendarView(false)
    const onOpenCalendar = () => setCalendarView(true)
    window.addEventListener('dragon:open-inbox', onOpenInbox)
    window.addEventListener('dragon:open-calendar', onOpenCalendar)
    if (useCalendarStore.getState().consumePendingCalendarOpen()) {
      setCalendarView(true)
    }
    return () => {
      window.removeEventListener('dragon:open-inbox', onOpenInbox)
      window.removeEventListener('dragon:open-calendar', onOpenCalendar)
    }
  }, [])

  const openNewChat = () => {
    setNewChatOpen(true)
    setUserQuery('')
    void loadUsers()
  }

  const startDirect = async (target: string) => {
    if (creatingFor) return
    setCreatingFor(target)
    try {
      const result = await inboxApi.createDirect(target)
      if (result.thread) {
        applyThread(result.thread)
        selectThread(result.thread.id)
      }
      setNewChatOpen(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('发起对话失败'))
    } finally {
      setCreatingFor(null)
    }
  }

  // 切换会话时加载消息
  useEffect(() => {
    setComposer('')
    setHasMore(false)
    if (!activeThreadId) {
      setMessages([])
      return
    }
    setMessages([])
    void loadMessages(activeThreadId)
  }, [activeThreadId, loadMessages])

  // 实时消息事件：刷新当前会话消息；更新会话列表由 InboxNotifier 处理。
  useEffect(() => {
    const onEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<InboxEventBody>).detail
      if (!detail) return
      if (detail.action === 'thread_update') {
        void refresh()
        return
      }
      const activeId = activeIdRef.current
      if (detail.thread_id && detail.thread_id === activeId) {
        if (detail.action === 'message' || detail.action === 'question_resolved') {
          void loadMessages(activeId)
        }
      }
    }
    window.addEventListener('dragon:inbox-event', onEvent as EventListener)
    return () => window.removeEventListener('dragon:inbox-event', onEvent as EventListener)
  }, [loadMessages, refresh])

  // 当前会话处于激活状态且窗口可见时，新消息自动标记已读
  useEffect(() => {
    const activeId = activeIdRef.current
    if (!activeId || !messages.length) return
    if (document.hidden) return
    void markRead(activeId, messages, currentThread)
  }, [messages, currentThread, markRead])

  const handleAnswer = useCallback(
    async (question: InboxMessage, text: string) => {
      const threadId = question.thread_id
      try {
        const result = await inboxApi.answer(threadId, question.id, text)
        if (result.thread) applyThread(result.thread)
        if (activeIdRef.current === threadId) {
          await loadMessages(threadId)
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('回答失败'))
      }
    },
    [applyThread, loadMessages, toast],
  )

  const handleSend = useCallback(async () => {
    const threadId = activeThreadId
    const text = composer.trim()
    if (!threadId || !text || sending) return
    setSending(true)
    try {
      const result = await inboxApi.send(threadId, text)
      setComposer('')
      if (result.thread) applyThread(result.thread)
      await loadMessages(threadId)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('发送失败'))
    } finally {
      setSending(false)
    }
  }, [activeThreadId, applyThread, composer, loadMessages, sending, toast])

  const openThread = (threadId: string) => {
    setCalendarView(false)
    selectThread(threadId)
    const thread = useInboxStore.getState().threads.find((item) => item.id === threadId)
    if (thread && thread.unread_count > 0) {
      applyThread({ ...thread, unread_count: 0 })
    }
  }

  const renderThreadList = () => (
    <aside className={`inbox-sidebar${activeThreadId || calendarView ? ' has-active' : ''}`}>
      <div className="inbox-sidebar-head">
        <div className="inbox-sidebar-title">
          <Inbox size={18} />
          <span>{t('消息')}</span>
        </div>
        <div className="inbox-sidebar-actions">
          <Tooltip title={t('发起私信')}>
            <Button
              type="text"
              size="small"
              icon={<Plus size={17} />}
              aria-label={t('发起私信')}
              onClick={openNewChat}
            />
          </Tooltip>
          <Tooltip title={t('刷新')}>
            <Button
              type="text"
              size="small"
              icon={<RefreshCw size={15} />}
              loading={loading}
              onClick={() => void refresh()}
            />
          </Tooltip>
        </div>
      </div>
      <div className="inbox-pinned">
        <button
          type="button"
          className={`inbox-thread-item inbox-pinned-item${calendarView ? ' active' : ''}`}
          onClick={() => setCalendarView(true)}
        >
          <span className="inbox-thread-icon inbox-pinned-icon">
            <CalendarDays size={16} />
          </span>
          <span className="inbox-thread-main">
            <span className="inbox-thread-top">
              <span className="inbox-thread-title">{t('日历 · 待办 · 行程 · 日志')}</span>
              {calendarSummary.todayCount > 0 && (
                <span className="inbox-pinned-badge">{calendarSummary.todayCount}</span>
              )}
            </span>
            <span className="inbox-thread-bottom">
              <span className="inbox-thread-preview">{calendarSummary.subtitle}</span>
            </span>
          </span>
        </button>
        <div className="inbox-pinned-divider" />
      </div>
      <div className="inbox-thread-list">
        {threads.length === 0 && !loading && (
          <div className="inbox-empty-list">{t('暂无消息')}</div>
        )}
        {threads.map((thread) => (
          <button
            key={thread.id}
            type="button"
            className={`inbox-thread-item${thread.id === activeThreadId ? ' active' : ''}`}
            onClick={() => openThread(thread.id)}
          >
            <span className="inbox-thread-icon">{THREAD_ICON[thread.type] || <Inbox size={16} />}</span>
            <span className="inbox-thread-main">
              <span className="inbox-thread-top">
                <span className="inbox-thread-title">{displayTitle(thread, username, nicknameOf)}</span>
                <span className="inbox-thread-time">
                  {formatTime(thread.last_message?.created_at || thread.updated_at)}
                </span>
              </span>
              <span className="inbox-thread-bottom">
                <span className="inbox-thread-preview">
                  {thread.last_message?.body || t('暂无消息')}
                </span>
                {thread.pending_count > 0 && (
                  <Tag color="orange" className="inbox-thread-tag">
                    {t('待回复 {{count}}', { count: thread.pending_count })}
                  </Tag>
                )}
                {thread.unread_count > 0 && (
                  <span className="inbox-unread-dot">{thread.unread_count > 99 ? '99+' : thread.unread_count}</span>
                )}
              </span>
            </span>
          </button>
        ))}
      </div>
    </aside>
  )

  const renderMessage = (item: InboxMessage) => {
    if (item.kind === 'question') {
      return (
        <div className="inbox-msg-row agent" key={item.id}>
          <div className="inbox-msg-avatar">{THREAD_ICON[currentThread?.type || 'task'] || <Bot size={15} />}</div>
          <QuestionCard message={item} onAnswer={handleAnswer} />
        </div>
      )
    }
    // 私信 / 群聊里对方的 sender_type 也是 user，需要按 sender_id 区分是不是自己发的。
    const mine = item.sender_type === 'user' && (!item.sender_id || item.sender_id === username)
    const isAlert = item.kind === 'alert'
    const isResult = item.kind === 'result'
    const payload = (item.payload || {}) as Record<string, unknown>
    const isCalendarReminder = item.kind === 'notice' && payload.action === 'open_calendar'
    const senderName = mine
      ? t('我')
      : item.sender_id || (item.sender_type === 'agent' ? 'AI' : t('系统'))
    return (
      <div className={`inbox-msg-row${mine ? ' mine' : ' other'}${isAlert ? ' alert' : ''}`} key={item.id}>
        {!mine && (
          <div className="inbox-msg-avatar">
            {item.sender_type === 'user'
              ? <User size={15} />
              : item.sender_type === 'agent' ? <Bot size={15} /> : <Server size={15} />}
          </div>
        )}
        <div className="inbox-msg-wrap">
          <div className="inbox-msg-meta">
            <span>{senderName}</span>
            <span>{formatTime(item.created_at)}</span>
          </div>
          <div className={`inbox-msg-bubble${isResult ? ' result' : ''}${item.kind === 'answer' ? ' answer' : ''}`}>
            {item.body}
          </div>
          {isCalendarReminder && <ReminderMessageActions message={item} />}
        </div>
      </div>
    )
  }

  return (
    <div className="dragon-inbox">
      {renderThreadList()}
      <section className={`inbox-main${activeThreadId || calendarView ? ' has-active' : ''}`}>
        {calendarView ? (
          <CalendarPanel onBack={() => setCalendarView(false)} />
        ) : !currentThread ? (
          <div className="inbox-placeholder">
            <Inbox size={42} />
            <div>{t('选择一个会话查看消息')}</div>
            <span>{t('AI 和脚本发来的通知与提问都会出现在这里')}</span>
          </div>
        ) : (
          <>
            <header className="inbox-main-head">
              <button
                type="button"
                className="inbox-back-btn"
                aria-label={t('返回会话列表')}
                onClick={() => selectThread(null)}
              >
                <ArrowLeft size={18} />
              </button>
              <div className="inbox-main-title">
                <span className="inbox-main-icon">{THREAD_ICON[currentThread.type] || <Inbox size={17} />}</span>
                <div>
                  <strong>{displayTitle(currentThread, username, nicknameOf)}</strong>
                  <span>{currentThread.type === 'task' ? t('任务助手') : currentThread.type === 'system' ? t('系统通知') : currentThread.type === 'direct' ? t('私信') : t('消息')}</span>
                </div>
              </div>
              <Tooltip title={t('刷新')}>
                <Button
                  type="text"
                  size="small"
                  icon={<RefreshCw size={15} />}
                  onClick={() => void loadMessages(currentThread.id)}
                />
              </Tooltip>
            </header>
            <div className="inbox-messages" ref={scrollRef}>
              {hasMore && (
                <div className="inbox-load-more">
                  <Button
                    size="small"
                    type="text"
                    icon={<ChevronUp size={14} />}
                    onClick={() => void loadMessages(currentThread.id, { beforeSeq: messages[0]?.seq })}
                  >
                    {t('加载更早的消息')}
                  </Button>
                </div>
              )}
              {messagesLoading && messages.length === 0 && (
                <div className="inbox-loading"><Spin /></div>
              )}
              {!messagesLoading && messages.length === 0 && (
                <div className="inbox-empty-messages">{t('还没有消息')}</div>
              )}
              {messages.map(renderMessage)}
            </div>
            <footer className="inbox-composer">
              <Input.TextArea
                value={composer}
                onChange={(event) => setComposer(event.target.value)}
                placeholder={t('输入消息，Enter 发送，Shift+Enter 换行')}
                autoSize={{ minRows: 1, maxRows: 5 }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void handleSend()
                  }
                }}
              />
              <Button
                type="primary"
                icon={<Send size={15} />}
                loading={sending}
                disabled={!composer.trim()}
                onClick={() => void handleSend()}
              >
                {t('发送')}
              </Button>
            </footer>
          </>
        )}
      </section>
      <Modal
        open={newChatOpen}
        title={t('发起私信')}
        footer={null}
        width={420}
        onCancel={() => setNewChatOpen(false)}
        destroyOnHidden
      >
        <div className="inbox-user-picker">
          <Input
            value={userQuery}
            onChange={(event) => setUserQuery(event.target.value)}
            placeholder={t('搜索用户名或昵称')}
            allowClear
            autoFocus
          />
          <div className="inbox-user-list">
            {usersLoading && users.length === 0 && (
              <div className="inbox-user-empty"><Spin size="small" /></div>
            )}
            {!usersLoading && users.length === 0 && (
              <div className="inbox-user-empty">{t('没有可发送私信的用户')}</div>
            )}
            {users
              .filter((item) => {
                const query = userQuery.trim().toLowerCase()
                if (!query) return true
                return (
                  item.username.toLowerCase().includes(query)
                  || (item.nickname || '').toLowerCase().includes(query)
                )
              })
              .map((item) => (
                <button
                  key={item.username}
                  type="button"
                  className="inbox-user-item"
                  disabled={creatingFor !== null}
                  onClick={() => void startDirect(item.username)}
                >
                  <span className="inbox-user-avatar">
                    <User size={15} />
                  </span>
                  <span className="inbox-user-info">
                    <strong>{item.nickname || item.username}</strong>
                    <span>@{item.username}</span>
                  </span>
                  {creatingFor === item.username && <Spin size="small" />}
                </button>
              ))}
          </div>
        </div>
      </Modal>
    </div>
  )
}
