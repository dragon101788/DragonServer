import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Boxes, Check, ChevronDown, Copy, FileDown, Folder, Globe, HardDrive, Laptop, Monitor,
  RefreshCw, Server, Smartphone, Sparkles, Undo2, UserRound,
} from 'lucide-react'
import { Button, Popover, Spin } from 'antd'
import { agentFileUrl } from './api'
import ApprovalCard from './ApprovalCard'
import BackgroundTaskCard from './BackgroundTaskCard'
import Markdown from './Markdown'
import ToolCard from './ToolCard'
import type {
  Approval, BackgroundTask, Message, QuestionAnswers, ToolCall, TurnUsage,
} from './types'
import { formatTokenVolume } from './usage'

interface StreamingBlock {
  kind: string
  text: string
  started_at?: number
}

// 这些工具已有专用卡片或面板，不再重复显示原始工具卡。
const HIDDEN_TOOL_CARDS = new Set([
  'TodoWrite', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion',
])

function turnTokens(usage?: Record<string, unknown> | null): number {
  if (!usage) return 0
  return (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0)
}

type TimelineEntry =
  | { kind: 'message'; key: string; at: number; order: number; message: Message }
  | { kind: 'stream'; key: string; at: number; order: number; block: StreamingBlock }
  | { kind: 'tool'; key: string; at: number; order: number; tool: ToolCall }
  | { kind: 'task'; key: string; at: number; order: number; task: BackgroundTask }
  | { kind: 'approval'; key: string; at: number; order: number; approval: Approval }

/** 当前会话执行目标：server=服务器，client=客户端（本机或 P2P 设备）。 */
export type ConversationTargetKind = 'server' | 'client'

/** 新对话空状态展示的环境信息卡片（主机 / 目录 / 工作空间 / 本机路径）。 */
export interface ChatEnvironmentItem {
  key: string
  label: string
  value: string
  icon: 'server' | 'client' | 'folder' | 'workspace' | 'host'
  tone?: 'server' | 'client'
  copyable?: boolean
  /** 点击卡片主体执行的动作（如打开目录）；设置后卡片主体变为按钮。 */
  onActivate?: () => void
  /** 卡片主体悬停提示。 */
  activateTitle?: string
  /** 打开主机选择器（仅主机卡片）。 */
  pickHost?: boolean
}

/** 主机选择器里的一个候选目标。 */
export interface ChatHostOption {
  key: string
  label: string
  description?: string
  /** null=服务器，'local'=当前电脑，其余为 P2P 设备 id。 */
  target: string | null
  kind: 'server' | 'client'
  platform?: string
  online?: boolean
  disabled?: boolean
  current?: boolean
}

export interface ChatHostPicker {
  options: ChatHostOption[]
  loading?: boolean
  onOpen?: () => void
  onRefresh?: () => void
  onSelect: (option: ChatHostOption) => void
}

const ENVIRONMENT_ICONS = {
  server: Server,
  client: Monitor,
  folder: Folder,
  workspace: Boxes,
  host: HardDrive,
} as const

function HostPickerPanel({ picker }: { picker: ChatHostPicker }) {
  const { t } = useTranslation()
  return (
    <div className="dragon-chat-host-panel">
      <div className="dragon-chat-host-panel-head">
        <span>{t('选择执行主机')}</span>
        {picker.onRefresh && (
          <button
            type="button"
            className="dragon-chat-host-refresh"
            title={t('刷新')}
            aria-label={t('刷新')}
            onClick={picker.onRefresh}
          >
            <RefreshCw size={13} className={picker.loading ? 'spinning' : undefined} />
          </button>
        )}
      </div>
      {picker.options.length === 0 ? (
        <div className="dragon-chat-host-empty">
          {picker.loading ? t('加载中…') : t('暂无可用主机')}
        </div>
      ) : (
        <div className="dragon-chat-host-list">
          {picker.options.map((option) => {
            const Icon = option.kind === 'server'
              ? Server
              : option.platform === 'android'
                ? Smartphone
                : option.platform === 'web'
                  ? Globe
                  : option.platform === 'desktop'
                    ? Laptop
                    : Monitor
            return (
              <button
                key={option.key}
                type="button"
                className={`dragon-chat-host-option${option.current ? ' active' : ''}${
                  option.kind === 'client' ? ' client' : ' server'
                }`}
                disabled={option.disabled}
                onClick={() => picker.onSelect(option)}
              >
                <span className={`dragon-chat-host-option-icon ${option.kind}`} aria-hidden>
                  <Icon size={16} strokeWidth={2.1} />
                </span>
                <span className="dragon-chat-host-option-main">
                  <span className="dragon-chat-host-option-label">
                    <span>{option.label}</span>
                    {option.current && <Check size={13} aria-hidden />}
                  </span>
                  {option.description && (
                    <span className="dragon-chat-host-option-sub">{option.description}</span>
                  )}
                </span>
                {option.kind === 'client' && (
                  <span
                    className={`dragon-chat-host-status${option.online ? ' online' : ''}`}
                    title={option.online ? t('在线') : t('离线')}
                  />
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** AI 头像：按会话目标显示服务器 / 客户端图标，颜色区分并带悬停说明。 */
function AssistantAvatar({ kind, label }: { kind: ConversationTargetKind; label?: string }) {
  return (
    <span
      className={`dragon-msg-avatar assistant ${kind}`}
      title={label}
      aria-label={label}
      role={label ? 'img' : undefined}
    >
      {kind === 'client' ? (
        <Monitor size={17} strokeWidth={2.2} aria-hidden />
      ) : (
        <Server size={17} strokeWidth={2.2} aria-hidden />
      )}
    </span>
  )
}

/** 单条消息独立 memo：流式输出时不会重渲染全部历史消息。 */
const MessageItem = memo(function MessageItem({
  message,
  busy,
  onRewind,
  onInstallApk,
  searchHit = false,
  searchCurrent = false,
  targetKind = 'server',
  targetLabel,
}: {
  message: Message
  busy: boolean
  onRewind?: (message: Message) => void
  onInstallApk?: (path: string, name: string) => void
  /** 会话内搜索：消息包含关键字。 */
  searchHit?: boolean
  /** 会话内搜索：当前定位到的消息。 */
  searchCurrent?: boolean
  /** 会话目标：服务器或客户端。 */
  targetKind?: ConversationTargetKind
  /** 目标说明（头像悬停提示）。 */
  targetLabel?: string
}) {
  const { t } = useTranslation()
  const content = message.content || {}
  const searchClass = `${searchHit ? ' dragon-msg-search-hit' : ''}${searchCurrent ? ' dragon-msg-search-current' : ''}`
  if (message.role === 'user') {
    return (
      <div className={`dragon-msg user${searchClass}`} data-message-id={message.id}>
        {onRewind && (
          <button
            type="button"
            className="dragon-msg-rewind"
            title={t('回退到这一轮之前')}
            aria-label={t('回退到这一轮之前')}
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation()
              onRewind(message)
            }}
          >
            <Undo2 size={14} />
          </button>
        )}
        <div className="dragon-msg-bubble">
          {content.text && <div className="dragon-msg-text">{content.text}</div>}
          {content.attachments && content.attachments.length > 0 && (
            <div className="dragon-msg-attachments">
              {content.attachments.map((item) =>
                item.kind === 'image' ? (
                  <a
                    key={item.stored_name}
                    href={agentFileUrl(item.stored_name)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <img src={agentFileUrl(item.stored_name)} alt={item.name} />
                  </a>
                ) : (
                  <a
                    key={item.stored_name}
                    className="dragon-msg-file"
                    href={agentFileUrl(item.stored_name, true)}
                  >
                    <FileDown size={15} />
                    {item.name}
                  </a>
                ),
              )}
            </div>
          )}
        </div>
        <span className="dragon-msg-avatar user">
          <UserRound size={16} />
        </span>
      </div>
    )
  }

  if (message.role === 'system' || message.kind === 'command') {
    return (
      <div className="dragon-msg-notice">
        {content.text || ''}
      </div>
    )
  }

  return (
    <div className={`dragon-msg assistant${searchClass}`} data-message-id={message.id}>
      <AssistantAvatar kind={targetKind} label={targetLabel} />
      {message.kind === 'thinking' ? (
        <details className="dragon-thinking">
          <summary>{t('思考过程')}</summary>
          <Markdown text={content.text || ''} onInstallApk={onInstallApk} />
        </details>
      ) : (
        <div className="dragon-msg-body">
          <Markdown text={content.text || ''} onInstallApk={onInstallApk} />
        </div>
      )}
    </div>
  )
})

export default function MessageThread({
  messages,
  streaming,
  tools,
  backgroundTasks = [],
  approvals,
  resolvedApprovals,
  onDecide,
  onSuggestion,
  onRewind,
  onStopBackgroundTask,
  busy = false,
  autoScroll,
  onScrollState,
  active = true,
  usage = null,
  foldThinking = false,
  onInstallApk,
  loading = false,
  conversationId = null,
  searchTerm = '',
  searchApiRef,
  onSearchInfo,
  targetKind = 'server',
  targetLabel,
  environment = [],
  onCopyText,
  hostPicker,
}: {
  messages: Message[]
  streaming: Record<string, StreamingBlock>
  tools: ToolCall[]
  backgroundTasks?: BackgroundTask[]
  approvals: Approval[]
  /** 已处理的提问/计划，只读回显在时间线里。 */
  resolvedApprovals: Approval[]
  onDecide: (
    approvalId: string,
    decision: string,
    answers?: QuestionAnswers,
  ) => void
  onSuggestion: (text: string) => void
  onRewind?: (message: Message) => void
  onStopBackgroundTask?: (taskId: string) => void
  busy?: boolean
  autoScroll: boolean
  onScrollState: (value: boolean) => void
  /** 视图重新显示时补一次贴底：隐藏期间不会触发尺寸变化。 */
  active?: boolean
  /** 最近一轮的耗时/费用/用量。 */
  usage?: TurnUsage | null
  /** 思考过程是否默认折叠（历史记录本就折叠，这里影响正在输出的思考）。 */
  foldThinking?: boolean
  /** AI 推送的 APK 安装链接（dragon-apk:）。 */
  onInstallApk?: (path: string, name: string) => void
  /** 首次切入且没有缓存时显示轻量骨架，避免闪出空状态。 */
  loading?: boolean
  /** 会话切换时先在绘制前把视口定位到底部。 */
  conversationId?: string | null
  /** 会话内搜索关键字（来自主界面顶栏搜索）。 */
  searchTerm?: string
  /** 顶栏上一处/下一处按钮驱动的定位接口。 */
  searchApiRef?: { current: { prev: () => void; next: () => void } | null }
  /** 回传命中数量与当前位置。 */
  onSearchInfo?: (info: { count: number; index: number }) => void
  /** 当前会话执行目标：服务器 / 客户端。 */
  targetKind?: ConversationTargetKind
  /** 目标说明（头像悬停提示）。 */
  targetLabel?: string
  /** 新对话空状态展示的环境信息。 */
  environment?: ChatEnvironmentItem[]
  /** 点击环境信息里的可复制项。 */
  onCopyText?: (text: string, label: string) => void
  /** 主机卡片的选择器配置。 */
  hostPicker?: ChatHostPicker
}) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)
  const streamEntries = Object.entries(streaming)
  // 与 autoScroll 同步的同步 ref：点击浮条时立刻置 false，防止已排队的贴底 effect
  // 抢在父组件状态提交前把视口拽回底部（移动端偶尔能撞上）。
  const followBottomRef = useRef(autoScroll)
  followBottomRef.current = autoScroll
  // 平滑定位进行中忽略 scroll 事件：动画第一帧滚动距离很小，若按常规阈值
  // 判断会误把 autoScroll 重新打开，流式输出随即把视口拽回底部。
  const jumpUntilRef = useRef(0)

  useEffect(() => {
    if (!autoScroll || !followBottomRef.current) return
    const container = containerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [messages, streaming, tools, approvals, autoScroll])

  // 切会话 / 骨架结束时在绘制前贴底，避免先画顶部再跳到底部造成闪烁。
  useLayoutEffect(() => {
    if (!autoScroll || !followBottomRef.current) return
    const container = containerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [conversationId, loading, autoScroll])

  useEffect(() => {
    if (!active || !autoScroll || !followBottomRef.current) return
    const container = containerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [active, autoScroll])

  // 会话内搜索：关键字匹配消息文本与附件名，支持顶栏上一处/下一处定位。
  const searchKey = (searchTerm || '').trim().toLowerCase()
  const searchMatches = useMemo(() => {
    if (!searchKey) return []
    return messages
      .filter((message) => message.role !== 'system' && message.kind !== 'command')
      .filter((message) => {
        const text = [
          message.content?.text || '',
          ...(message.content?.attachments || []).map((item) => item.name || ''),
        ].join('\n')
        return text.toLowerCase().includes(searchKey)
      })
      .map((message) => String(message.id))
  }, [messages, searchKey])

  const [searchIndex, setSearchIndex] = useState(0)
  useEffect(() => {
    setSearchIndex(0)
  }, [searchKey, conversationId])

  const safeSearchIndex =
    searchMatches.length > 0
      ? Math.min(Math.max(searchIndex, 0), searchMatches.length - 1)
      : -1
  const currentMatchId = safeSearchIndex >= 0 ? searchMatches[safeSearchIndex] : null
  const matchSet = useMemo(() => new Set(searchMatches), [searchMatches])

  const searchMatchCountRef = useRef(0)
  searchMatchCountRef.current = searchMatches.length
  useEffect(() => {
    if (!searchApiRef) return
    const api = {
      next: () => {
        const count = searchMatchCountRef.current
        if (!count) return
        setSearchIndex(
          (current) => (Math.min(Math.max(current, 0), count - 1) + 1) % count,
        )
      },
      prev: () => {
        const count = searchMatchCountRef.current
        if (!count) return
        setSearchIndex((current) => {
          const safe = Math.min(Math.max(current, 0), count - 1)
          return (safe - 1 + count) % count
        })
      },
    }
    searchApiRef.current = api
    return () => {
      if (searchApiRef.current === api) searchApiRef.current = null
    }
  }, [searchApiRef])

  useEffect(() => {
    onSearchInfo?.({ count: searchMatches.length, index: safeSearchIndex })
  }, [onSearchInfo, searchMatches.length, safeSearchIndex])

  // 定位到当前命中消息并暂停贴底跟随；搜索结束后用户可继续滚动阅读。
  useEffect(() => {
    if (!currentMatchId || !active) return
    const container = containerRef.current
    if (!container) return
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('.dragon-msg[data-message-id]'),
    ).find((node) => node.dataset.messageId === currentMatchId)
    if (!target) return
    followBottomRef.current = false
    onScrollState(false)
    jumpUntilRef.current = performance.now() + 1200
    const top =
      container.scrollTop +
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      16
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }, [currentMatchId, active, conversationId, onScrollState])

  // 用 CSS Custom Highlight API 给消息正文里的命中文字加底色（不改动 React 管理的 DOM）。
  useEffect(() => {
    const css = (
      globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }
    ).CSS
    const HighlightCtor = (
      globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
    ).Highlight
    const name = 'dragon-chat-search'
    const highlights = css?.highlights
    if (!highlights || !HighlightCtor) return
    if (!searchKey) {
      try {
        highlights.delete(name)
      } catch {
        /* 忽略 */
      }
      return
    }
    const container = containerRef.current
    if (!container) return
    const ranges: Range[] = []
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const textNode = node as Text
      const text = textNode.nodeValue || ''
      const lower = text.toLowerCase()
      let from = 0
      while (true) {
        const at = lower.indexOf(searchKey, from)
        if (at < 0) break
        const parent = textNode.parentElement
        if (parent && !parent.closest('.dragon-msg-avatar, script, style')) {
          const range = document.createRange()
          range.setStart(textNode, at)
          range.setEnd(textNode, at + searchKey.length)
          ranges.push(range)
        }
        from = at + searchKey.length
      }
      node = walker.nextNode()
    }
    if (!ranges.length) {
      try {
        highlights.delete(name)
      } catch {
        /* 忽略 */
      }
      return
    }
    try {
      highlights.set(name, new HighlightCtor(...ranges))
    } catch {
      /* 旧内核不支持时退回消息级高亮 */
    }
    return () => {
      try {
        highlights.delete(name)
      } catch {
        /* 忽略 */
      }
    }
  }, [searchKey, messages, streaming, tools, approvals, conversationId, active])

  // 顶部锚点跟随滚动：显示当前视口上方最近一条已滚出屏幕的用户提问；
  // 若下一条用户提问还在视口里（正在看它），则隐藏，避免和气泡重复。
  const lastUserMessage = [...messages].reverse().find((item) => item.role === 'user')
  const [pinnedMessageId, setPinnedMessageId] = useState<string | null>(null)

  const syncPinned = useCallback(() => {
    const container = containerRef.current
    if (!container || loading) {
      setPinnedMessageId(null)
      return
    }
    const containerRect = container.getBoundingClientRect()
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('.dragon-msg.user'))
    let aboveId: string | null = null
    let nextNode: HTMLElement | null = null
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (rect.bottom <= containerRect.top + 1) {
        aboveId = node.dataset.messageId ?? null
      } else {
        nextNode = node
        break
      }
    }
    if (!aboveId) {
      setPinnedMessageId(null)
      return
    }
    // 下一条提问完全在视口下方时，说明正在翻更早的历史，锚点对应上方那条提问；
    // 它若仍在视口内，则隐藏锚点。
    const nextVisible = nextNode
      ? nextNode.getBoundingClientRect().top < containerRect.bottom
      : false
    setPinnedMessageId(nextVisible ? null : aboveId)
  }, [loading])

  useEffect(() => {
    syncPinned()
  }, [
    syncPinned,
    messages,
    streaming,
    tools,
    approvals,
    backgroundTasks,
    conversationId,
    active,
  ])

  const handleScroll = () => {
    syncPinned()
    if (performance.now() < jumpUntilRef.current) return
    const container = containerRef.current
    if (!container) return
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight
    onScrollState(distance < 80)
  }

  // 点顶部锚点时滚到锚点对应的那条用户提问。
  const scrollToCurrentRequest = () => {
    const container = containerRef.current
    if (!container || !pinnedMessageId) return
    // 内容不足一屏时没有可定位的位置，保持原来的贴底行为。
    if (container.scrollHeight - container.clientHeight < 80) return
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('.dragon-msg.user'),
    ).find((node) => node.dataset.messageId === pinnedMessageId)
    if (!target) return
    // 先关掉贴底跟随，并在一小段时间内忽略 scroll 事件：
    // 平滑滚动第一帧的位移很小，若此时按阈值判断会把 autoScroll 重新打开，
    // 流式输出就会把视口拽回底部。后面的滚动事件会继续保持关闭状态。
    followBottomRef.current = false
    onScrollState(false)
    jumpUntilRef.current = performance.now() + 1200
    // 锚点是零高度覆盖层，不占布局；目标进入视口后锚点自动隐藏。
    const top =
      container.scrollTop +
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      12
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }

  // 把消息、流式块、工具调用、审批按发生时间交错排序，而不是把工具统一堆到最后。
  const timeline: TimelineEntry[] = []
  messages.forEach((message, index) => {
    timeline.push({
      kind: 'message',
      key: `m-${message.id}`,
      at: Number(message.created_at) || Number(message.ts) || 0,
      order: Number(message.seq) || index,
      message,
    })
  })
  streamEntries.forEach(([messageId, block], index) => {
    timeline.push({
      kind: 'stream',
      key: `s-${messageId}`,
      at: Number(block.started_at) || Date.now(),
      order: index,
      block,
    })
  })
  backgroundTasks.forEach((task, index) => {
    timeline.push({
      kind: 'task',
      key: `bg-${task.task_id}`,
      at: Number(task.started_at) || 0,
      order: index,
      task,
    })
  })

  // 普通工具的审批已经有工具卡记录，只回显提问/计划这类“没有工具卡”的已处理卡片。
  const visibleResolved = resolvedApprovals.filter(
    (approval) =>
      HIDDEN_TOOL_CARDS.has(approval.tool_name)
      || approval.kind === 'question'
      || approval.kind === 'plan',
  )
  const allApprovals = [...approvals, ...visibleResolved]
  const approvalsByTool = new Map<string, Approval[]>()
  for (const approval of allApprovals) {
    const toolKey = String(approval.tool_use_id || approval.tool_call_id || '')
    if (!toolKey) continue
    const list = approvalsByTool.get(toolKey) || []
    list.push(approval)
    approvalsByTool.set(toolKey, list)
  }
  const toolByUseId = new Map(tools.map((tool) => [tool.tool_use_id, tool]))

  const renderedApprovals = new Set<Approval>()
  tools.forEach((tool, index) => {
    const at = Number(tool.started_at) || 0
    if (!HIDDEN_TOOL_CARDS.has(tool.tool_name)) {
      timeline.push({
        kind: 'tool',
        key: `t-${tool.tool_use_id}`,
        at,
        order: Number(tool.id) || index,
        tool,
      })
    }
    const matched = approvalsByTool.get(tool.tool_use_id) || []
    matched.forEach((approval, approvalIndex) => {
      renderedApprovals.add(approval)
      timeline.push({
        kind: 'approval',
        key: `a-${approval.id || approval.approval_id || approvalIndex}`,
        at: at + 0.5 + approvalIndex * 0.001,
        order: index * 100 + approvalIndex,
        approval,
      })
    })
  })
  allApprovals.forEach((approval, index) => {
    if (renderedApprovals.has(approval)) return
    timeline.push({
      kind: 'approval',
      key: `a-u-${approval.id || approval.approval_id || index}`,
      // 没有对应工具记录时按审批创建时间放回时间线；旧数据没有时间戳则放在末尾。
      at: Number(approval.created_at) || Number.MAX_SAFE_INTEGER - 1,
      order: index,
      approval,
    })
  })
  timeline.sort((left, right) => left.at - right.at || left.order - right.order)

  const renderMessage = (message: Message) => (
    <MessageItem
      key={`m-${message.id}`}
      message={message}
      busy={busy}
      onRewind={onRewind}
      onInstallApk={onInstallApk}
      searchHit={matchSet.has(String(message.id))}
      searchCurrent={currentMatchId === String(message.id)}
      targetKind={targetKind}
      targetLabel={targetLabel}
    />
  )

  const empty = timeline.length === 0
  const pinnedMessage = pinnedMessageId
    ? messages.find((item) => String(item.id) === pinnedMessageId) || null
    : null
  const requestText = (pinnedMessage?.content?.text || '').trim()
  const requestAttachments = pinnedMessage?.content?.attachments || []
  const currentRequestText =
    requestText
    || (requestAttachments.length === 1
      ? requestAttachments[0].name
      : requestAttachments.length > 1
        ? t('附件 {{count}} 个', { count: requestAttachments.length })
        : '')
  const pinnedIsCurrent = Boolean(
    pinnedMessage && lastUserMessage && pinnedMessage.id === lastUserMessage.id,
  )

  return (
    <div className="dragon-chat-messages" ref={containerRef} onScroll={handleScroll}>
      {loading ? (
        <div className="dragon-chat-loading" role="status" aria-label={t('正在加载对话')}>
          <Spin />
        </div>
      ) : empty ? (
        <div className="dragon-chat-empty">
          <div className="dragon-chat-empty-mark">
            <Sparkles size={28} />
          </div>
          <h2>{t('开始和 AI 对话')}</h2>
          <p>{t('可以帮你整理文件、查找内容、管理托管服务，或部署轻量项目。')}</p>
          {environment.length > 0 && (
            <div className="dragon-chat-env" role="list">
              {environment.map((item) => {
                const Icon = ENVIRONMENT_ICONS[item.icon] || Folder
                const canCopyClick = Boolean(!item.onActivate && item.copyable && onCopyText && item.value)
                const showCopyButton = Boolean(
                  item.onActivate && item.copyable && onCopyText && item.value,
                )
                const body = (
                  <>
                    <span className={`dragon-chat-env-icon icon-${item.icon}`} aria-hidden>
                      <Icon size={16} strokeWidth={2.1} />
                    </span>
                    <span className="dragon-chat-env-body">
                      <span className="dragon-chat-env-label">{item.label}</span>
                      <span className="dragon-chat-env-value" title={item.value}>
                        {item.value}
                      </span>
                    </span>
                  </>
                )
                const caret = item.pickHost ? (
                  <ChevronDown size={14} className="dragon-chat-env-caret" aria-hidden />
                ) : null
                const card = (
                  <div
                    key={item.key}
                    className={`dragon-chat-env-card${
                      item.tone ? ` tone-${item.tone}` : ''
                    }${item.onActivate || canCopyClick ? ' clickable' : ''}${
                      item.pickHost ? ' pick-host' : ''
                    }`}
                    role="listitem"
                  >
                    {item.onActivate ? (
                      <button
                        type="button"
                        className="dragon-chat-env-main activate"
                        title={item.activateTitle || `${item.label} · ${item.value}`}
                        onClick={item.onActivate}
                      >
                        {body}
                        {caret}
                      </button>
                    ) : canCopyClick ? (
                      <button
                        type="button"
                        className="dragon-chat-env-main activate"
                        title={`${item.value} · ${t('点击复制')}`}
                        onClick={() => onCopyText?.(item.value, item.label)}
                      >
                        {body}
                        {caret}
                      </button>
                    ) : (
                      <div className="dragon-chat-env-main">
                        {body}
                        {caret}
                      </div>
                    )}
                    {showCopyButton && (
                      <button
                        type="button"
                        className="dragon-chat-env-copy"
                        title={t('复制路径')}
                        aria-label={t('复制路径')}
                        onClick={(event) => {
                          event.stopPropagation()
                          onCopyText?.(item.value, item.label)
                        }}
                      >
                        <Copy size={12} aria-hidden />
                      </button>
                    )}
                  </div>
                )
                if (item.pickHost && hostPicker) {
                  return (
                    <Popover
                      key={item.key}
                      trigger="click"
                      placement="bottomLeft"
                      onOpenChange={(open) => {
                        if (open) hostPicker.onOpen?.()
                      }}
                      content={<HostPickerPanel picker={hostPicker} />}
                    >
                      {card}
                    </Popover>
                  )
                }
                return card
              })}
            </div>
          )}
          <div className="dragon-chat-suggestions">
            {[
              t('帮我看看当前目录，整理一下文件结构'),
              t('列出当前托管的服务，并告诉我哪些没在运行'),
              t('找一个我最近上传的文档，总结它的内容'),
              t('把这个目录里的图片按日期分类'),
            ].map((text) => (
              <Button key={text} onClick={() => onSuggestion(text)}>
                {text}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <div className="dragon-chat-thread">
          {pinnedMessage && currentRequestText && (
            <div className="dragon-chat-pinned-anchor">
              <button
                type="button"
                className="dragon-chat-current-request"
                onClick={scrollToCurrentRequest}
                title={t('跳转到这条提问')}
                aria-label={t('跳转到这条提问')}
              >
                <span>{busy && pinnedIsCurrent ? t('本轮要求') : t('提问')}</span>
                <span className="dragon-chat-current-request-text">
                  {currentRequestText}
                </span>
              </button>
            </div>
          )}
          {timeline.map((entry) => {
            if (entry.kind === 'message') return renderMessage(entry.message)
            if (entry.kind === 'tool') {
              return (
                <div className="dragon-tool-item" key={entry.key}>
                  <ToolCard tool={entry.tool} />
                </div>
              )
            }
            if (entry.kind === 'task') {
              return (
                <div className="dragon-tool-item" key={entry.key}>
                  <BackgroundTaskCard
                    task={entry.task}
                    onStop={onStopBackgroundTask}
                  />
                </div>
              )
            }
            if (entry.kind === 'approval') {
              return (
                <ApprovalCard
                  approval={entry.approval}
                  toolResult={
                    toolByUseId.get(
                      String(entry.approval.tool_use_id || entry.approval.tool_call_id || ''),
                    )?.result?.content
                  }
                  key={entry.key}
                  onDecide={onDecide}
                />
              )
            }
            const block = entry.block
            return (
              <div className="dragon-msg assistant" key={entry.key}>
                <AssistantAvatar kind={targetKind} label={targetLabel} />
                {block.kind === 'thinking' ? (
                  <details className="dragon-thinking" open={!foldThinking}>
                    <summary>{t('思考过程')}</summary>
                    <Markdown text={block.text} onInstallApk={onInstallApk} />
                  </details>
                ) : (
                  <div className="dragon-msg-body dragon-streaming">
                    <Markdown text={block.text} onInstallApk={onInstallApk} />
                    <span className="dragon-cursor" />
                  </div>
                )}
              </div>
            )
          })}

          {usage && turnTokens(usage.usage) > 0 && (
            <div className="dragon-turn-usage" title={t('本轮消耗 tokens')}>
              {formatTokenVolume(turnTokens(usage.usage))}
            </div>
          )}

          <div ref={endRef} />
        </div>
      )}
    </div>
  )
}
