import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, Empty, Input } from 'antd'
import {
  AppWindow, Clock, MessageSquarePlus, Monitor, Pencil, Search, Server, Trash2,
} from 'lucide-react'
import type { Conversation, ConversationActivity } from './types'
import { formatTokenVolume } from './usage'

function formatTime(ts: number | undefined, locale: string): string {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' })
}

export default function ConversationList({
  conversations,
  currentId,
  activity = {},
  onSelect,
  onCreate,
  onRename,
  onDelete,
  onPopout,
  onCreateWindow,
}: {
  conversations: Conversation[]
  currentId: string | null
  activity?: Record<string, ConversationActivity>
  onSelect: (conversation: Conversation) => void
  onCreate: () => void
  onRename: (conversation: Conversation) => void
  onDelete: (conversation: Conversation) => void
  /** 桌面客户端：在新的独立窗口打开该对话。 */
  onPopout?: (conversation: Conversation) => void
  /** 桌面客户端：在新的独立窗口新建对话。 */
  onCreateWindow?: () => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language === 'en' ? 'en-US' : 'zh-CN'
  const [search, setSearch] = useState('')
  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return conversations.filter((item) => {
      // 还没发过消息的会话（新建后未发送的草稿）不进入列表。
      if (item.message_count === 0) return false
      if (!keyword) return true
      return String(item.title || '').toLowerCase().includes(keyword)
    })
  }, [conversations, search])

  return (
    <div className="dragon-chat-conversations">
      <div className="dragon-chat-list-tools">
        <Input
          allowClear
          size="small"
          prefix={<Search size={14} />}
          placeholder={t('搜索对话')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button type="primary" icon={<MessageSquarePlus size={16} />} onClick={onCreate}>
          {t('新对话')}
        </Button>
        {onCreateWindow && (
          <Button
            icon={<AppWindow size={15} />}
            onClick={onCreateWindow}
            aria-label={t('在新窗口新建对话')}
            title={t('在新窗口新建对话')}
          />
        )}
      </div>

      <div className="dragon-chat-conv-list">
        {filtered.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('暂无对话')} />
        ) : (
          filtered.map((conversation) => {
            const state = activity[conversation.id]
            // 服务端 running 和实时活动状态任一为真都视为运行中，避免列表刷新滞后。
            const running = Boolean(state?.running || conversation.running)
            const backgroundRunning = Number(conversation.background_tasks_running || 0) > 0
            const isClient = Boolean(conversation.client_target)
            const targetTitle = isClient
              ? (conversation.client_target === 'local' ? t('客户端对话 · 本机') : t('客户端对话 · 远程设备'))
              : t('服务器对话')
            return (
            <div
              key={conversation.id}
              className={`dragon-chat-conv ${conversation.id === currentId ? 'active' : ''}`}
              onClick={() => onSelect(conversation)}
              role="button"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') onSelect(conversation)
              }}
            >
              <div className="dragon-chat-conv-main">
                <div className="dragon-chat-conv-title">
                  <span
                    className={`dragon-chat-conv-target ${isClient ? 'client' : 'server'}`}
                    title={targetTitle}
                    aria-label={targetTitle}
                    role="img"
                  >
                    {isClient ? (
                      <Monitor size={13} strokeWidth={2.2} aria-hidden />
                    ) : (
                      <Server size={13} strokeWidth={2.2} aria-hidden />
                    )}
                  </span>
                  <span className="dragon-chat-conv-title-text">
                    {conversation.title || t('新对话')}
                  </span>
                  {running && (
                    <span
                      className={`dragon-chat-conv-spinner${
                        state?.waiting ? ' waiting' : ''
                      }`}
                      role="status"
                      aria-label={state?.waiting ? t('等待确认') : t('正在执行')}
                      title={state?.waiting ? t('等待确认') : t('正在执行')}
                    />
                  )}
                  {backgroundRunning && (
                    <span
                      className="dragon-chat-conv-bg"
                      role="status"
                      aria-label={t('后台任务运行中')}
                      title={t('后台任务运行中')}
                    >
                      <Clock size={12} />
                    </span>
                  )}
                </div>
                <div className="dragon-chat-conv-meta">
                  {formatTime(conversation.updated_at, locale)}
                  {formatTokenVolume(conversation.total_tokens)
                    ? ` · ${formatTokenVolume(conversation.total_tokens)}`
                    : ''}
                </div>
              </div>
              <div className="dragon-chat-conv-actions">
                {onPopout && (
                  <button
                    type="button"
                    className="dragon-chat-conv-action"
                    aria-label={t('在新窗口打开')}
                    title={t('在新窗口打开')}
                    onClick={(event) => {
                      event.stopPropagation()
                      onPopout(conversation)
                    }}
                  >
                    <AppWindow size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="dragon-chat-conv-action"
                  aria-label={t('重命名')}
                  title={t('重命名')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onRename(conversation)
                  }}
                >
                  <Pencil size={14} />
                </button>
                <button
                  type="button"
                  className="dragon-chat-conv-action danger"
                  aria-label={
                    running || backgroundRunning
                      ? t('运行中的对话不能删除')
                      : t('删除')
                  }
                  title={
                    running
                      ? t('对话正在运行，结束后才能删除')
                      : backgroundRunning
                        ? t('会话有后台任务运行中，结束后才能删除')
                        : t('删除')
                  }
                  disabled={running || backgroundRunning}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (running || backgroundRunning) return
                    onDelete(conversation)
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
            )
          })
        )}
      </div>
    </div>
  )
}
