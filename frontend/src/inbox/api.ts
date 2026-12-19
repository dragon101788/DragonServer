import { apiJson } from '../api/http'
import i18n from '../i18n'

export interface InboxMessage {
  id: number
  thread_id: string
  seq: number
  sender_type: 'user' | 'agent' | 'system'
  sender_id: string
  kind: 'text' | 'question' | 'answer' | 'notice' | 'alert' | 'result'
  body: string
  payload: Record<string, unknown> | null
  reply_to: number | null
  status: string | null
  resolved_at: number | null
  resolved_by: string | null
  created_at: number
}

export interface InboxThread {
  id: string
  type: 'assistant' | 'task' | 'system' | 'direct' | 'group'
  title: string
  created_by: string
  agent_conversation_id: string | null
  created_at: number
  updated_at: number
  meta: Record<string, unknown>
  last_message: InboxMessage | null
  max_seq: number
  unread_count: number
  pending_count: number
  last_read_seq: number
  muted: boolean
  role: string
  participants?: { username: string; role: string }[]
}

export interface InboxUser {
  username: string
  nickname: string
}

export interface InboxThreadsResult {
  threads: InboxThread[]
  unread_count: number
  pending_count: number
}

export interface InboxMessagesResult {
  thread_id: string
  messages: InboxMessage[]
  has_more: boolean
  thread: InboxThread | null
}

export interface InboxEventBody {
  action: 'message' | 'question_resolved' | 'read' | 'thread_update'
  thread_id: string
  thread?: InboxThread | null
  message?: InboxMessage
  answer?: InboxMessage | null
  username?: string
  last_read_seq?: number
}

export const inboxApi = {
  users: () => apiJson<{ users: InboxUser[] }>('/api/inbox/users'),
  createDirect: (username: string) =>
    apiJson<{ thread: InboxThread }>('/api/inbox/direct', {
      method: 'POST',
      body: JSON.stringify({ username }),
    }),
  threads: () => apiJson<InboxThreadsResult>('/api/inbox/threads'),
  messages: (threadId: string, beforeSeq?: number, limit = 50) => {
    const params = new URLSearchParams({ limit: String(limit) })
    if (beforeSeq) params.set('before_seq', String(beforeSeq))
    return apiJson<InboxMessagesResult>(
      `/api/inbox/threads/${encodeURIComponent(threadId)}/messages?${params.toString()}`,
    )
  },
  send: (threadId: string, body: string) =>
    apiJson<{ thread: InboxThread; message: InboxMessage }>(
      `/api/inbox/threads/${encodeURIComponent(threadId)}/messages`,
      { method: 'POST', body: JSON.stringify({ body }) },
    ),
  read: (threadId: string, seq?: number) =>
    apiJson<{ thread: InboxThread }>(
      `/api/inbox/threads/${encodeURIComponent(threadId)}/read`,
      { method: 'POST', body: JSON.stringify(seq ? { seq } : {}) },
    ),
  answer: (threadId: string, messageId: number, body: string) =>
    apiJson<{ question: InboxMessage; answer: InboxMessage | null; thread: InboxThread }>(
      `/api/inbox/threads/${encodeURIComponent(threadId)}/answer`,
      { method: 'POST', body: JSON.stringify({ message_id: messageId, body }) },
    ),
}

export function inboxSenderLabel(message: InboxMessage | null | undefined): string {
  if (!message) return ''
  if (message.sender_type === 'user') return message.sender_id || i18n.t('用户')
  if (message.sender_type === 'agent') return message.sender_id || 'AI'
  return message.sender_id || i18n.t('系统')
}
