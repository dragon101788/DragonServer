export type Role = 'user' | 'assistant' | 'system'

export interface Conversation {
  id: string
  username?: string
  title: string
  created_at: number
  updated_at: number
  archived?: number
  cli_session_id?: string | null
  cwd?: string | null
  context_path?: string | null
  model?: string | null
  effort?: string | null
  permission_mode?: string | null
  total_cost_usd?: number | null
  last_error?: string | null
}

export interface Attachment {
  name: string
  stored_name: string
  kind: 'image' | 'file'
  size?: number
  mime?: string
}

export interface MessageContent {
  text?: string
  attachments?: Attachment[]
}

export interface Message {
  id: number
  conversation_id: string
  seq: number
  turn_id?: string | null
  role: Role
  kind: 'text' | 'thinking' | 'command' | 'notice'
  content: MessageContent
  complete?: boolean
  created_at: number
  ts?: number
}

export interface ToolCall {
  id?: number
  tool_use_id: string
  tool_name: string
  input: Record<string, unknown>
  result?: { content?: string } | null
  error?: string | null
  status?: string
  risk_level?: string | null
  started_at?: number
  finished_at?: number | null
}

export interface Approval {
  id: string
  approval_id?: string
  conversation_id?: string
  tool_call_id?: string | null
  tool_use_id?: string | null
  tool_name: string
  input: Record<string, unknown>
  summary?: string
  risk_level?: string
  reason?: string
  can_always_allow?: boolean
  status?: string
  expires_at?: number
}

export interface History {
  conversation: Conversation
  messages: Message[]
  tool_calls: ToolCall[]
  pending_approvals: Approval[]
  context_usage?: unknown
}

export interface RewindResult {
  conversation: Conversation
  messages: Message[]
  tool_calls: ToolCall[]
  /** 被回退那一轮的用户原文，用来放回输入框重新编辑。 */
  text: string
  turn_id: string
}

export interface AgentInfo {
  username?: string
  is_superadmin?: boolean
  model?: string | null
  default_effort?: string
  sdk_version?: string
  started?: boolean
  [key: string]: unknown
}

export interface ContextUsage {
  used?: number
  total?: number
  percent?: number
  [key: string]: unknown
}
