import { apiFetch, apiJson, ensureApiBase, serverOrigin } from '../api/http'
import { getStoredToken } from '../api/token'
import type { Conversation, History, RewindResult } from './types'

export const agentApi = {
  health: () => apiJson<Record<string, unknown>>('/api/agent/health'),
  conversations: async () => {
    const data = await apiJson<{ conversations?: Conversation[] }>('/api/agent/conversations')
    return data.conversations ?? []
  },
  createConversation: (
    title?: string,
    contextPath?: string | null,
    clientTarget?: string | null,
    clientDir?: string | null,
  ) =>
    apiJson<Conversation>('/api/agent/conversations', {
      method: 'POST',
      body: JSON.stringify({
        title,
        context_path: contextPath || undefined,
        client_target: clientTarget || undefined,
        client_dir: clientDir || undefined,
      }),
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
  compact: (id: string) =>
    apiJson<{ ok: boolean; turn_id?: string }>(
      `/api/agent/conversations/${encodeURIComponent(id)}/compact`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  searchFiles: async (id: string, query: string) => {
    const data = await apiJson<{ files?: { path: string; name: string }[] }>(
      `/api/agent/files?conversation_id=${encodeURIComponent(id)}&q=${encodeURIComponent(query)}`,
    )
    return data.files ?? []
  },
  rewind: (id: string, body: { message_id?: number; turn_id?: string } = {}) =>
    apiJson<RewindResult>(
      `/api/agent/conversations/${encodeURIComponent(id)}/rewind`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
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

export interface AgentPromptInfo {
  /** 用户自定义提示词文件内容；为空表示仍在用内置模板。 */
  prompt: string
  /** 内置模板原文（含 {{变量}} 占位符）。 */
  template: string
  is_custom: boolean
  is_superadmin: boolean
  file: string
}

export interface AgentPreferences {
  /** 用户默认权限模式：新建对话和“默认”选项都跟随它。 */
  permission_mode: 'standard' | 'auto' | 'bypass'
  /** 默认模型 ID；为空时使用服务端全局配置。 */
  model: string | null
  /** 默认推理深度；为空时使用服务端全局配置。 */
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null
  /** AI 回复语言：与界面语言同步，用于系统提示词里的“回复用{{language}}”。 */
  language: 'zh' | 'en'
  /** 是否允许 AI 在自己的 WebDAV 主目录内写文件（含轻服务代码）。 */
  file_write: boolean
  /** 是否允许 AI 使用服务器端工具。 */
  server_ai: boolean
  /** 本地 AI：仅允许控制当前这台电脑客户端。 */
  local_ai: boolean
  /** 客户端 AI（P2P）：允许经 P2P 控制同账号其他设备。 */
  p2p_ai: boolean
  /** SuperAdmin 在用户管理中授予的 AI 能力上限；未授权的能力开关会被禁用。 */
  ai_permissions?: {
    server_ai: boolean
    local_ai: boolean
    p2p_ai: boolean
  }
  /** 客户端 AI 能力分级（第一阶段仅使用 diagnose）。 */
  client_ai_caps: {
    diagnose: boolean
    files: boolean
    command: boolean
    registry: boolean
    admin: boolean
  }
}

export function getAgentPreferences(): Promise<AgentPreferences> {
  return apiJson<AgentPreferences>('/api/agent/preferences')
}

export function saveAgentPreferences(
  patch: Partial<
    Pick<
      AgentPreferences,
      | 'permission_mode' | 'model' | 'effort' | 'language' | 'file_write'
      | 'server_ai' | 'local_ai' | 'p2p_ai' | 'client_ai_caps'
    >
  >,
): Promise<AgentPreferences> {
  return apiJson<AgentPreferences>('/api/agent/preferences', {
    method: 'POST',
    body: JSON.stringify(patch),
  })
}

export function getAgentPrompt(): Promise<AgentPromptInfo> {
  return apiJson<AgentPromptInfo>('/api/agent/prompt')
}

export function saveAgentPrompt(
  prompt: string,
): Promise<{ message: string; is_custom: boolean }> {
  return apiJson('/api/agent/prompt', {
    method: 'POST',
    body: JSON.stringify({ prompt }),
  })
}

export function agentFileUrl(storedName: string, download = false): string {
  const base = `${serverOrigin()}/api/agent/uploads/${encodeURIComponent(storedName)}`
  const params = new URLSearchParams()
  if (download) params.set('download', '1')
  // 打包客户端里页面是 https://localhost，<img>/<a> 需要显式带 token。
  if (ensureApiBase()) {
    const token = getStoredToken()
    if (token) params.set('token', token)
  }
  const query = params.toString()
  return query ? `${base}?${query}` : base
}

export function agentSocketUrl(): string {
  const base = new URL(serverOrigin())
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  const token = getStoredToken()
  // 打包客户端里页面是 https://localhost，WebSocket 也要显式带 token（WS 不能设请求头）。
  const query = ensureApiBase() && token ? `?token=${encodeURIComponent(token)}` : ''
  return `${protocol}//${base.host}/api/agent_ws${query}`
}
