import { useMemo, useState } from 'react'
import { Button, Empty, Input } from 'antd'
import { MessageSquarePlus, Search, Trash2, Pencil } from 'lucide-react'
import type { Conversation, ConversationActivity } from './types'

function formatTime(ts?: number): string {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

export default function ConversationList({
  conversations,
  currentId,
  activity = {},
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: {
  conversations: Conversation[]
  currentId: string | null
  activity?: Record<string, ConversationActivity>
  onSelect: (conversation: Conversation) => void
  onCreate: () => void
  onRename: (conversation: Conversation) => void
  onDelete: (conversation: Conversation) => void
}) {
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
          placeholder="搜索对话"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button type="primary" icon={<MessageSquarePlus size={16} />} onClick={onCreate}>
          新对话
        </Button>
      </div>

      <div className="dragon-chat-conv-list">
        {filtered.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无对话" />
        ) : (
          filtered.map((conversation) => {
            const state = activity[conversation.id]
            // 服务端 running 和实时活动状态任一为真都视为运行中，避免列表刷新滞后。
            const running = Boolean(state?.running || conversation.running)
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
                  <span className="dragon-chat-conv-title-text">
                    {conversation.title || '新对话'}
                  </span>
                  {running && (
                    <span
                      className={`dragon-chat-conv-spinner${
                        state?.waiting ? ' waiting' : ''
                      }`}
                      role="status"
                      aria-label={state?.waiting ? '等待确认' : '正在执行'}
                      title={state?.waiting ? '等待确认' : '正在执行'}
                    />
                  )}
                </div>
                <div className="dragon-chat-conv-meta">
                  {formatTime(conversation.updated_at)}
                  {conversation.total_cost_usd ? ` · $${Number(conversation.total_cost_usd).toFixed(3)}` : ''}
                </div>
              </div>
              <div className="dragon-chat-conv-actions">
                <button
                  type="button"
                  className="dragon-chat-conv-action"
                  aria-label="重命名"
                  title="重命名"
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
                  aria-label={running ? '运行中的对话不能删除' : '删除'}
                  title={running ? '对话正在运行，结束后才能删除' : '删除'}
                  disabled={running}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (running) return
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
