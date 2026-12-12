import { apiFetch, apiJson } from '../api/http'
import type { Conversation, History } from './types'

export const agentApi = {
  health: () => apiJson<Record<string, unknown>>('/api/agent/health'),
  conversations: async () => {
    const data = await apiJson<{ conversations?: Conversation[] }>('/api/agent/conversations')
    return data.conversations ?? []
  },
  createConversation: (title?: string, contextPath?: string | null) =>
    apiJson<Conversation>('/api/agent/conversations', {
      method: 'POST',
      body: JSON.stringify({ title, context_path: contextPath || undefined }),
    }),
  history: (id: string) =>
    apiJson<History>(`/api/agent/conversations/${encodeURIComponent(id)}/history`),
  rename: (id: string, title: string) =>
    apiJson<Conversation>(`/api/agent/conversations/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  remove: (id: string) =>
    apiJson<unknown>(`/api/agent/conversations/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  updateSettings: (id: string, body: Record<string, unknown>) =>
    apiJson<Conversation>(`/api/agent/conversations/${encodeURIComponent(id)}/settings`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  upload: async (file: File) => {
    const form = new FormData()
    form.append('file', file)
    const response = await apiFetch('/api/agent/uploads', { method: 'POST', body: form }, {
      timeoutMs: 120_000,
    })
    return (await response.json()) as {
      name: string
      stored_name: string
      kind: 'image' | 'file'
      size?: number
      mime?: string
    }
  },
}

export function agentFileUrl(storedName: string, download = false): string {
  const base = `/api/agent/uploads/${encodeURIComponent(storedName)}`
  return download ? `${base}?download=1` : base
}

export function agentSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/agent_ws`
}
