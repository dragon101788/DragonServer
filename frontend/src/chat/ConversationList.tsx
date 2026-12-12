import { useMemo, useState } from 'react'
import { Button, Dropdown, Empty, Input, type MenuProps } from 'antd'
import { MessageSquarePlus, MoreHorizontal, Search, Trash2, Pencil } from 'lucide-react'
import type { Conversation } from './types'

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
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: {
  conversations: Conversation[]
  currentId: string | null
  onSelect: (conversation: Conversation) => void
  onCreate: () => void
  onRename: (conversation: Conversation) => void
  onDelete: (conversation: Conversation) => void
}) {
  const [search, setSearch] = useState('')
  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return conversations
    return conversations.filter((item) =>
      String(item.title || '').toLowerCase().includes(keyword),
    )
  }, [conversations, search])

  const menuFor = (conversation: Conversation): MenuProps['items'] => [
    {
      key: 'rename',
      icon: <Pencil size={14} />,
      label: '重命名',
      onClick: () => onRename(conversation),
    },
    {
      key: 'delete',
      icon: <Trash2 size={14} />,
      label: '删除',
      danger: true,
      onClick: () => onDelete(conversation),
    },
  ]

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
          filtered.map((conversation) => (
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
                <div className="dragon-chat-conv-title">{conversation.title || '新对话'}</div>
                <div className="dragon-chat-conv-meta">
                  {formatTime(conversation.updated_at)}
                  {conversation.total_cost_usd ? ` · $${Number(conversation.total_cost_usd).toFixed(3)}` : ''}
                </div>
              </div>
              <Dropdown menu={{ items: menuFor(conversation) }} trigger={['click']}>
                <button
                  type="button"
                  className="dragon-chat-conv-more"
                  aria-label="更多操作"
                  onClick={(event) => event.stopPropagation()}
                >
                  <MoreHorizontal size={16} />
                </button>
              </Dropdown>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
