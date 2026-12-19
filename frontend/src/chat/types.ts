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
  /** 客户端 AI 目标设备：空表示服务器，local 表示当前电脑客户端，否则为 P2P 设备 id。 */
  client_target?: string | null
  /** 目标客户端机器上的真实目录（如 D:\IMPORTANT\结构设计）。 */
  client_dir?: string | null
  /** 1 表示计划模式：只读规划，提交计划后才执行。 */
  plan_mode?: number | null
  total_cost_usd?: number | null
  /** 会话累计消耗的 tokens（input + output）。 */
  total_tokens?: number | null
  /** 最近一轮的用量快照；切回会话时用于恢复底部用量行。 */
  last_usage?: TurnUsage | null
  last_error?: string | null
  /** 服务端补充：该会话的消息条数；为 0 说明还没发过消息，不进入列表。 */
  message_count?: number
  /** 服务端补充：该会话是否有正在执行的回合。 */
  running?: boolean
  /** 服务端补充：该会话是否有等待用户确认的审批。 */
  waiting_approval?: boolean
  /** 服务端补充：仍在运行的后台任务数量。 */
  background_tasks_running?: number
}

export interface BackgroundTaskUsage {
  total_tokens?: number
  tool_uses?: number
  duration_ms?: number
  [key: string]: unknown
}

export interface BackgroundTask {
  id?: number
  conversation_id?: string
  task_id: string
  turn_id?: string | null
  tool_use_id?: string | null
  description?: string
  task_type?: string | null
  status: string
  output_file?: string | null
  summary?: string | null
  usage?: BackgroundTaskUsage | null
  last_tool_name?: string | null
  started_at?: number
  updated_at?: number
  finished_at?: number | null
}

export interface ConversationActivity {
  running?: boolean
  waiting?: boolean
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

export interface QuestionOption {
  label: string
  description?: string
  preview?: string
}

export interface Question {
  question: string
  header?: string
  /** choice 为默认；text 是自由输入；number 是数值区间。 */
  kind?: 'choice' | 'text' | 'number'
  description?: string
  options?: QuestionOption[]
  multiSelect?: boolean
  placeholder?: string
  min?: number
  max?: number
  step?: number
  defaultValue?: number
  unit?: string
}

/** 键是问题原文，值是选项 label（多选时是数组）。 */
export type QuestionAnswers = Record<string, string | string[]>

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
  /** 用户最终选择：allow_once / allow_always / allow_project / skip / deny / timeout。 */
  decision?: string
  /** 问题卡片里用户提交的答案（问题原文 -> 选项或自定义文本）。 */
  answers?: QuestionAnswers
  created_at?: number
  decided_at?: number
  decided_by?: string | null
  note?: string | null
  /** question 表示 AskUserQuestion，plan 表示 ExitPlanMode 计划审批。 */
  kind?: 'approval' | 'question' | 'plan' | string
  questions?: Question[]
  /** 计划模式的计划正文。 */
  plan?: string
}

export interface TurnUsage {
  turn_id?: string
  cost_usd?: number
  duration_ms?: number
  usage?: Record<string, unknown> | null
}

export interface TodoItem {
  content: string
  status?: 'pending' | 'in_progress' | 'completed' | string
  activeForm?: string
}

export interface History {
  conversation: Conversation
  messages: Message[]
  tool_calls: ToolCall[]
  background_tasks?: BackgroundTask[]
  pending_approvals: Approval[]
  /** 已处理的审批，用于时间线只读回显。 */
  approvals?: Approval[]
  context_usage?: unknown
  last_usage?: TurnUsage | null
}

export interface RewindResult {
  conversation: Conversation
  messages: Message[]
  tool_calls: ToolCall[]
  background_tasks?: BackgroundTask[]
  approvals?: Approval[]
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
  /** 后端支持多会话运行状态（订阅全部会话、列表显示圈圈）。 */
  conversation_activity?: boolean
  /** 服务器工作空间路径 / 项目根目录路径。 */
  workspace_root?: string
  project_root?: string
  /** 工作空间对应的 WebDAV 虚拟路径（可直接在文件管理器中打开）。 */
  workspace_virtual_path?: string
  info?: { conversation_activity?: boolean; [key: string]: unknown }
  [key: string]: unknown
}

export interface ContextUsage {
  used?: number
  total?: number
  percent?: number
  [key: string]: unknown
}
