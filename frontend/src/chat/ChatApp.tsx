import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Alert, App as AntdApp, Badge, Button, Drawer, Input, Modal, Progress, Select, Slider, Space, Switch, Tag,
  Tooltip,
} from 'antd'
import {
  Bell, Bot, ClipboardList, Clock, Copy, Cpu, Folder, ListCollapse, LogOut, Menu,
  MessageSquarePlus, Monitor, Moon, PanelLeftOpen, Play, ScrollText, Server, Settings,
  ShieldCheck, SlidersHorizontal, Sun, Undo2, Wifi, WifiOff, X,
} from 'lucide-react'
import { webdavUrl } from '../api/webdav'
import { setAndroidAiTaskActive } from '../api/androidKeepAlive'
import { listP2PDevices, listP2PPeers, type P2PDevice } from '../api/p2p'
import { buildRemotePath, isRemotePath, parseRemotePath } from '../api/remote'
import { DEVICE_ROOT, isDevicePath, toNativePath } from '../api/device'
import { p2pClient } from '../p2p/client'
import { requestP2PRemote } from '../utils/p2pRelay'
import { useIsMobile } from '../hooks/useIsMobile'
import { useAuthStore } from '../stores/auth'
import { useMusicStore } from '../music/store'
import { useUiStore } from '../stores/ui'
import { openInboxThread, useInboxStore } from '../inbox/store'
import {
  agentApi, getAgentPreferences, getAgentPrompt, saveAgentPreferences, saveAgentPrompt,
  type AgentPreferences,
} from './api'
import { isBackgroundTaskActive } from './BackgroundTaskCard'
import { clipboardFiles } from './clipboard'
import ConversationList from './ConversationList'
import ChatDirectoryPicker, { type ChatDirectoryChoice } from './ChatDirectoryPicker'
import MessageThread, {
  type ChatEnvironmentItem, type ChatHostOption, type ChatHostPicker,
} from './MessageThread'
import Composer from './Composer'
import TodoPanel from './TodoPanel'
import {
  playTurnSound, readTurnSound, readTurnSoundPreset, readTurnSoundVolume, TURN_SOUND_OPTIONS,
  turnSoundSupported, turnSoundUsesNotificationStream, unlockTurnSound, writeTurnSound,
  writeTurnSoundPreset, writeTurnSoundVolume, type TurnSoundPreset,
} from './notify'
import { readFoldThinking, writeFoldThinking } from './prefs'
import ChatTitleButton from './ScrollingTitle'
import { useTurnNoticeStore } from './turnNotice'
import { useAgentSocket } from './useAgentSocket'
import {
  canOpenMultiWindow,
  openChatInNewWindow,
  setChildWindowTitle,
} from '../utils/childWindows'
import type {
  AgentInfo, Approval, Attachment, BackgroundTask, ContextUsage, Conversation,
  ConversationActivity, History, Message, QuestionAnswers, TodoItem, ToolCall, TurnUsage,
} from './types'
import './chat.css'

interface StreamingBlock {
  kind: string
  text: string
  started_at?: number
}

const STATUS_TEXT: Record<string, string> = {
  idle: '待命',
  thinking: '思考中',
  running: '执行中',
  waiting_approval: '等待确认',
  error: '出错',
}

function encodeHashPath(path: string | null): string {
  if (!path) return '/'
  if (path === '/') return '/'
  return `/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`
}

function readContextFromHash(): string | null {
  const raw = window.location.hash.replace(/^#/, '')
  if (!raw) return null
  const pathPart = raw.split('?')[0]
  if (!pathPart || pathPart === '/') return pathPart === '/' ? '/' : null
  if (pathPart.startsWith('/c/')) return null
  try {
    return `/${pathPart.split('/').filter(Boolean).map(decodeURIComponent).join('/')}`
  } catch {
    return `/${pathPart.replace(/^\/+/, '')}`
  }
}

function contextTitle(path: string | null): string | undefined {
  if (!path || path === '/' || path === DEVICE_ROOT || path === '/_remote') return undefined
  const parts = path.split('/').filter(Boolean)
  const last = parts[parts.length - 1]
  if (!last || last === '_device' || last === '_remote' || last === 'UNC') return undefined
  return last
}

/** 远程设备目录自动绑定该设备；其它路径不额外绑定机器。 */
function deriveClientTarget(path: string | null | undefined): string | null {
  if (!path || !isRemotePath(path)) return null
  return parseRemotePath(path)?.deviceId || null
}

/** 本机虚拟路径转成目标电脑上的真实目录（桌面端 D:\... / 安卓 /storage/...）。 */
function deriveClientDir(
  path: string | null | undefined,
  target: string | null | undefined,
): string | null {
  if (!path || target !== 'local' || !isDevicePath(path)) return null
  try {
    return toNativePath(path) || null
  } catch {
    return null
  }
}

/** 会话是否属于当前「目录 + 机器」来源。 */
function matchesLocation(
  conversation: Conversation,
  path: string | null,
  target: string | null,
): boolean {
  if ((conversation.context_path || null) !== path) return false
  if (!target) return true
  const conversationTarget = conversation.client_target || null
  return conversationTarget === target
}

function readHashId(): string | null {
  const raw = window.location.hash.replace(/^#/, '')
  const [pathPart, queryPart] = raw.split('?')
  const params = new URLSearchParams(queryPart || '')
  const queryId = params.get('c')
  if (queryId) return decodeURIComponent(queryId)
  const match = pathPart.match(/^\/c\/([^/]+)/)
  return match ? decodeURIComponent(match[1]) : null
}

function setHashId(
  id: string | null,
  contextPath: string | null = readContextFromHash(),
) {
  const base = `${window.location.pathname}${window.location.search}`
  let hash = ''
  if (contextPath) {
    hash = `#${encodeHashPath(contextPath)}`
    if (id) hash += `?c=${encodeURIComponent(id)}`
  } else if (id) {
    hash = `#/c/${encodeURIComponent(id)}`
  }
  window.history.replaceState(null, '', `${base}${hash}`)
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error ?? '未知错误')
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  }
}

const LAST_CONVERSATION_KEY = 'dragon.chat.lastConversation'

interface LastConversation {
  id: string
  /** 选中对话时所处的浏览目录；同一目录来回切换时用它恢复。 */
  browse: string | null
}

function lastConversationKey(username: string | null): string {
  return `${LAST_CONVERSATION_KEY}.${username || 'anonymous'}`
}

function readLastConversation(username: string | null): LastConversation | null {
  try {
    const raw = localStorage.getItem(lastConversationKey(username))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<LastConversation>
    if (typeof parsed.id !== 'string' || !parsed.id) return null
    return {
      id: parsed.id,
      browse: typeof parsed.browse === 'string' ? parsed.browse : null,
    }
  } catch {
    return null
  }
}

function writeLastConversation(username: string | null, value: LastConversation) {
  try {
    localStorage.setItem(lastConversationKey(username), JSON.stringify(value))
  } catch {
    // 隐私模式下 localStorage 不可用，忽略即可。
  }
}

function clearLastConversation(username: string | null) {
  try {
    localStorage.removeItem(lastConversationKey(username))
  } catch {
    /* ignore */
  }
}

/** 会话历史内存缓存上限；长会话单份可能接近 1MB，不宜缓存太多。 */
const HISTORY_CACHE_LIMIT = 5
/** 缓存超过这个时间就重新向服务端取一次快照。 */
const HISTORY_TTL_MS = 60_000
/** WebSocket 历史快照迟迟不回时的兜底等待。 */
const HISTORY_FALLBACK_MS = 6_000

interface CachedHistory {
  history: History
  /** 廉价签名，用于判断后台刷新回来的快照是否和当前渲染的一致。 */
  signature: string
  at: number
  /** 非当前会话收到过新事件，下次切入需要刷新。 */
  dirty: boolean
}

function historySignature(history: History): string {
  const conversation = history.conversation
  const messages = history.messages || []
  const tools = history.tool_calls || []
  const tasks = history.background_tasks || []
  const approvals = history.pending_approvals || []
  const resolved = history.approvals || []
  const last = messages[messages.length - 1]
  return [
    conversation?.id || '',
    conversation?.updated_at || 0,
    messages.length,
    last?.id ?? 0,
    tools.length,
    tasks.map((item) => `${item.task_id}:${item.status}:${item.updated_at || 0}`).join(','),
    approvals.length,
    resolved.length,
  ].join(':')
}

function trimHistoryCache(cache: Map<string, CachedHistory>) {
  while (cache.size > HISTORY_CACHE_LIMIT) {
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of cache) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at
        oldestKey = key
      }
    }
    if (!oldestKey) break
    cache.delete(oldestKey)
  }
}

export default function ChatApp({
  hideHeader = false,
  contextPath: contextPathProp,
  clientTarget: clientTargetProp,
  clientDir: clientDirProp,
  active = true,
  onOpenDirectory,
  onOpenInFiles,
  onShowConversation,
  searchTerm = '',
  searchApiRef,
  onSearchInfo,
}: {
  hideHeader?: boolean
  contextPath?: string | null
  /** 当前文件来源绑定的机器：'local' 表示本机，远程设备目录为设备 id，云盘为 null。 */
  clientTarget?: string | null
  /** 客户端目标机器上的真实目录（如 D:\IMPORTANT\结构设计）。 */
  clientDir?: string | null
  /** 嵌在主视图里时，切到其他视图会隐藏但保持挂载；重新显示时用它判断是否需要切换目录会话。 */
  active?: boolean
  /** 将当前浏览目录切换到指定 WebDAV 目录（保持当前视图）；未提供时跳转到主界面聊天视图。 */
  onOpenDirectory?: (path: string) => void
  /** 在文件管理器中打开指定目录（切换到文件视图）。 */
  onOpenInFiles?: (path: string) => void
  /** 点击 AI 完成提示时切回聊天视图（嵌在主界面时由文件管理器收起其他视图与浮层）。 */
  onShowConversation?: (conversation: Conversation) => void
  /** 主界面顶栏搜索传入的会话关键字。 */
  searchTerm?: string
  /** 供顶栏的上一处/下一处按钮驱动会话内搜索定位。 */
  searchApiRef?: { current: { prev: () => void; next: () => void } | null }
  /** 回传当前会话的命中数量与当前位置。 */
  onSearchInfo?: (info: { count: number; index: number }) => void
} = {}) {
  const manageHash = contextPathProp === undefined
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const isMobile = useIsMobile()
  const username = useAuthStore((state) => state.username)
  const logout = useAuthStore((state) => state.logout)
  const theme = useUiStore((state) => state.theme)
  const toggleTheme = useUiStore((state) => state.toggleTheme)
  const language = useUiStore((state) => state.language)
  const inboxUnread = useInboxStore((state) => state.unreadCount)

  const embed = useMemo(
    () => new URLSearchParams(window.location.search).get('embed') === '1',
    [],
  )

  const [conversations, setConversations] = useState<Conversation[]>([])
  const conversationsRef = useRef<Conversation[]>([])
  const [activity, setActivity] = useState<Record<string, ConversationActivity>>({})
  const [currentId, setCurrentId] = useState<string | null>(null)
  const currentIdRef = useRef<string | null>(null)
  const [currentConv, setCurrentConv] = useState<Conversation | null>(null)

  // 独立对话窗口：标题跟随当前对话，便于任务栏/Alt+Tab 区分多个对话窗口。
  useEffect(() => {
    if (!manageHash) return
    const title = currentConv?.title ? `${currentConv.title} · AI 对话` : 'AI 对话 · Dragon'
    setChildWindowTitle(title)
  }, [manageHash, currentConv?.title])
  const [messages, setMessages] = useState<Message[]>([])
  const messagesRef = useRef<Message[]>([])
  const seenRef = useRef<Set<number>>(new Set())
  // 已加载完历史的会话 id；只有它等于 currentIdRef 时，才把状态写回缓存，避免串会话。
  const loadedIdRef = useRef<string | null>(null)
  const historyCacheRef = useRef<Map<string, CachedHistory>>(new Map())
  const historyFallbackTimerRef = useRef<number | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [streaming, setStreaming] = useState<Record<string, StreamingBlock>>({})
  const streamingRef = useRef<Record<string, StreamingBlock>>({})
  const [tools, setTools] = useState<ToolCall[]>([])
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([])
  const taskStatusRef = useRef<Record<string, string>>({})
  const [approvals, setApprovals] = useState<Approval[]>([])
  // 已处理的提问/计划审批：保留在时间线里只读展示，不再随 pending 一起消失。
  const [resolvedApprovals, setResolvedApprovals] = useState<Approval[]>([])
  const approvalsRef = useRef<Approval[]>([])
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null)
  const [turnUsage, setTurnUsage] = useState<TurnUsage | null>(null)
  const [agentInfo, setAgentInfo] = useState<AgentInfo | null>(null)
  const [aiPrefs, setAiPrefs] = useState<AgentPreferences | null>(null)
  const [hostPeers, setHostPeers] = useState<P2PDevice[]>([])
  const [hostPickerLoading, setHostPickerLoading] = useState(false)
  const [switchingHost, setSwitchingHost] = useState(false)
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false)
  const [status, setStatus] = useState('idle')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(!isMobile && !embed)
  const chatRootRef = useRef<HTMLDivElement>(null)
  const [autoScroll, setAutoScroll] = useState(true)
  const [contextPath, setContextPath] = useState<string | null>(() =>
    contextPathProp !== undefined ? contextPathProp : readContextFromHash(),
  )

  useEffect(() => {
    if (contextPathProp === undefined) return
    setContextPath(contextPathProp)
  }, [contextPathProp])

  // 会话创建时绑定的机器：优先使用文件来源传入的目标，独立窗口按远程路径推导。
  const locationPath = contextPathProp !== undefined ? contextPathProp || null : contextPath
  const locationTarget = useMemo(() => {
    if (clientTargetProp !== undefined) return clientTargetProp || null
    return deriveClientTarget(locationPath)
  }, [clientTargetProp, locationPath])
  const locationClientDir = useMemo(() => {
    if (clientDirProp !== undefined) return clientDirProp || null
    return deriveClientDir(locationPath, locationTarget)
  }, [clientDirProp, locationPath, locationTarget])

  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({})
  // 会话绑定的机器：null 表示服务器（云盘/服务器目录），'local' 为当前电脑，其余为 P2P 设备 id。
  const displayTarget = currentConv
    ? (currentConv.client_target || null)
    : locationTarget
  const targetKind = displayTarget ? 'client' : 'server'
  const targetName = displayTarget
    ? (displayTarget === 'local' ? t('本机') : (deviceNames[displayTarget] || displayTarget))
    : t('服务器')
  const targetLabel = targetKind === 'client'
    ? t('客户端 AI · {{name}}', { name: targetName })
    : t('服务器 AI · 在服务器上执行')
  const isSuperadmin = Boolean(agentInfo?.is_superadmin || agentInfo?.info?.is_superadmin)
  const workspaceRoot = String(
    (agentInfo as Record<string, unknown> | null)?.workspace_root
    ?? agentInfo?.info?.workspace_root
    ?? '',
  )
  const workspaceVirtualPath = String(
    (agentInfo as Record<string, unknown> | null)?.workspace_virtual_path
    ?? agentInfo?.info?.workspace_virtual_path
    ?? '',
  )

  useEffect(() => {
    if (!displayTarget || displayTarget === 'local') return
    let cancelled = false
    void listP2PDevices()
      .then((result) => {
        if (cancelled) return
        const names: Record<string, string> = {}
        for (const device of result.devices || []) names[device.id] = device.name
        setDeviceNames((previous) => ({ ...previous, ...names }))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [displayTarget])

  // 事件/选择逻辑里读取“当前对话”的最新值，避免闭包拿到旧会话。
  const currentConvRef = useRef<Conversation | null>(null)
  useEffect(() => {
    currentConvRef.current = currentConv
  }, [currentConv])

  const syncHash = useCallback(
    (id: string | null, context: string | null = contextPath) => {
      if (manageHash) setHashId(id, context)
    },
    [contextPath, manageHash],
  )
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<
    'runtime' | 'permission' | 'display' | 'directory' | 'prompt' | 'notify'
  >('runtime')
  const [settingsModel, setSettingsModel] = useState('')
  const [settingsEffort, setSettingsEffort] = useState('default')
  const [settingsMode, setSettingsMode] = useState('default')
  // 设置页里配置的用户默认值；对话选“默认”时跟随它们。
  const [defaultPermission, setDefaultPermission] =
    useState<AgentPreferences['permission_mode']>('standard')
  const [defaultFileWrite, setDefaultFileWrite] = useState(false)
  const [defaultModel, setDefaultModel] = useState('')
  const [defaultEffort, setDefaultEffort] = useState('default')
  const [settingsPlan, setSettingsPlan] = useState(false)
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [promptText, setPromptText] = useState('')
  const [promptTemplate, setPromptTemplate] = useState('')
  const [promptIsCustom, setPromptIsCustom] = useState(false)
  const [promptLoading, setPromptLoading] = useState(false)
  const [promptSaving, setPromptSaving] = useState(false)
  const [turnSound, setTurnSound] = useState(readTurnSound)
  const [turnSoundPreset, setTurnSoundPreset] = useState(readTurnSoundPreset)
  const [turnSoundVolume, setTurnSoundVolume] = useState(readTurnSoundVolume)
  const [foldThinking, setFoldThinking] = useState(readFoldThinking)
  const [chatApkTask, setChatApkTask] = useState<{ name: string; percent: number } | null>(null)
  // 事件回调里读取最新开关，避免把状态塞进依赖导致重复订阅。
  const turnSoundRef = useRef(turnSound)
  useEffect(() => {
    turnSoundRef.current = turnSound
  }, [turnSound])
  // 点击完成提示时的打开动作需要 selectConversation 等后置定义，用 ref 转发。
  const openConversationRef = useRef<(conversationId: string) => void>(() => undefined)
  // 从完成提示返回对话时，跳过“聊天视图跟随当前浏览目录”的一次同步，确保定位到提示对应的对话。
  const skipContextSyncRef = useRef<string | null>(null)
  // 手动停止的会话不播放完成音；回合真正开始时清掉标记。
  const stoppedRef = useRef<Set<string>>(new Set())
  // 已经响过的提问，避免同一审批被重复推送时反复响铃。
  const soundedQuestionsRef = useRef<Set<string>>(new Set())

  // Android：只要有 AI 回合在运行或等待回答，就临时开启后台保活（前台服务 +
  // 唤醒锁 + Wi-Fi 锁），避免息屏后进程被冻结 / 网络休眠收不到完成事件和提示音。
  const aiTurnActive = busy
    || Object.values(activity).some((item) => item.running || item.waiting)
  useEffect(() => {
    setAndroidAiTaskActive(aiTurnActive)
  }, [aiTurnActive])
  useEffect(() => () => setAndroidAiTaskActive(false), [])

  // 移动端：从屏幕左边缘向右滑动打开对话侧栏（抽屉）。
  useEffect(() => {
    const root = chatRootRef.current
    if (!root || !isMobile || sidebarOpen) return
    const EDGE_ZONE = 48
    const OPEN_DISTANCE = 56
    let tracking = false
    let startX = 0
    let startY = 0
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        tracking = false
        return
      }
      const touch = event.touches[0]
      if (touch.clientX > EDGE_ZONE) {
        tracking = false
        return
      }
      tracking = true
      startX = touch.clientX
      startY = touch.clientY
    }
    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (dx >= OPEN_DISTANCE && dx > Math.abs(dy) * 1.5) {
        tracking = false
        setSidebarOpen(true)
        return
      }
      // 明显纵向滚动或反向移动时放弃本次手势，避免误触。
      if (Math.abs(dy) > 40 || dx < -12) {
        tracking = false
      }
    }
    const stopTracking = () => {
      tracking = false
    }
    root.addEventListener('touchstart', onTouchStart, { passive: true })
    root.addEventListener('touchmove', onTouchMove, { passive: true })
    root.addEventListener('touchend', stopTracking, { passive: true })
    root.addEventListener('touchcancel', stopTracking, { passive: true })
    return () => {
      root.removeEventListener('touchstart', onTouchStart)
      root.removeEventListener('touchmove', onTouchMove)
      root.removeEventListener('touchend', stopTracking)
      root.removeEventListener('touchcancel', stopTracking)
    }
  }, [isMobile, sidebarOpen])

  useEffect(() => {
    let cancelled = false
    void getAgentPreferences()
      .then((value) => {
        if (cancelled) return
        setDefaultPermission(value.permission_mode)
        setDefaultFileWrite(Boolean(value.file_write))
        setDefaultModel(value.model || '')
        setDefaultEffort(value.effort || 'default')
        setAiPrefs(value)
        // 系统提示词里的“回复用{{language}}”在后端渲染，这里把界面语言同步过去。
        if (value.language !== language) {
          void saveAgentPreferences({ language }).catch(() => {})
        }
      })
      .catch(() => {
        // 读取失败时保持内置默认值，不影响正常聊天。
      })
    return () => {
      cancelled = true
    }
  }, [username, language])

  useEffect(() => {
    setSettingsModel(currentConv?.model || '')
    setSettingsEffort(currentConv?.effort || 'default')
    setSettingsMode(currentConv?.permission_mode || 'default')
    setSettingsPlan(Boolean(currentConv?.plan_mode))
  }, [
    currentConv?.id,
    currentConv?.model,
    currentConv?.effort,
    currentConv?.permission_mode,
    currentConv?.plan_mode,
  ])
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const bootRef = useRef(false)
  const subscribedRef = useRef<Set<string>>(new Set())
  // 旧版 AI 运行时不支持多会话活动状态；确认能力后再批量订阅，避免触发历史回放风暴。
  const supportsActivityRef = useRef(false)
  const sendRef = useRef<(tag: string, body?: Record<string, unknown>) => boolean>(
    () => false,
  )

  const clearHistoryFallback = useCallback(() => {
    if (historyFallbackTimerRef.current != null) {
      window.clearTimeout(historyFallbackTimerRef.current)
      historyFallbackTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    conversationsRef.current = conversations
  }, [conversations])

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  /** pending 审批同时写入 ref，保证紧接着到达的 resolved 事件一定能找到对应卡片。 */
  const setPendingApprovals = useCallback((next: Approval[]) => {
    approvalsRef.current = next
    setApprovals(next)
  }, [])

  // 当前会话的状态变化写回缓存，切走再切回无需重新拉取。
  useEffect(() => {
    const id = currentIdRef.current
    if (!id || loadedIdRef.current !== id) return
    const entry = historyCacheRef.current.get(id)
    if (!entry) return
    const history: History = {
      conversation: currentConv || entry.history.conversation,
      messages,
      tool_calls: tools,
      background_tasks: backgroundTasks,
      pending_approvals: approvals,
      approvals: resolvedApprovals,
      context_usage: contextUsage ?? undefined,
      last_usage: turnUsage ?? undefined,
    }
    entry.history = history
    entry.signature = historySignature(history)
    entry.at = Date.now()
    entry.dirty = false
  }, [
    currentConv, messages, tools, backgroundTasks, approvals, resolvedApprovals,
    contextUsage, turnUsage,
  ])

  // 切换账号时清掉上一位用户的历史缓存。
  useEffect(() => {
    historyCacheRef.current.clear()
    loadedIdRef.current = null
  }, [username])

  useEffect(() => clearHistoryFallback, [clearHistoryFallback])

  // 订阅所有会话：切换会话时旧会话继续执行，列表也能实时显示运行状态。
  // history=false 时只建立订阅，不触发历史回放（当前会话由快照订阅或缓存恢复）。
  const subscribeConversation = useCallback(
    (conversationId: string | null, withHistory = false): boolean => {
      if (!conversationId) return false
      // 只订阅增量时，已经订阅过就不必再发；需要历史快照时则总是重新请求。
      if (!withHistory && subscribedRef.current.has(conversationId)) return true
      const sent = sendRef.current('agent_subscribe', {
        conversation_id: conversationId,
        history: withHistory,
      })
      if (sent) subscribedRef.current.add(conversationId)
      return sent
    },
    [],
  )

  const setConversationActivity = useCallback(
    (conversationId: string, patch: ConversationActivity, replace = false) => {
      if (!conversationId) return
      setActivity((previous) => {
        const current = replace ? {} : previous[conversationId] || {}
        const nextState = { ...current, ...patch }
        if (!nextState.running && !nextState.waiting) {
          if (!previous[conversationId]) return previous
          const next = { ...previous }
          delete next[conversationId]
          return next
        }
        if (
          previous[conversationId]?.running === nextState.running &&
          previous[conversationId]?.waiting === nextState.waiting
        ) {
          return previous
        }
        return { ...previous, [conversationId]: nextState }
      })
    },
    [],
  )

  const subscribeAll = useCallback(
    (list: Conversation[]) => {
      if (!supportsActivityRef.current) return
      for (const conversation of list) {
        if (conversation?.id) subscribeConversation(conversation.id)
      }
    },
    [subscribeConversation],
  )

  // 连接建立前先用 REST 拉一次基础信息，确保新对话页尽早显示工作空间/本机路径。
  useEffect(() => {
    let cancelled = false
    void agentApi.health()
      .then((data) => {
        if (cancelled || !data) return
        setAgentInfo((previous) => ({
          ...(previous || {}),
          ...data,
          info: { ...(previous?.info || {}), ...data },
        }) as AgentInfo)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const supported = Boolean(
      agentInfo?.conversation_activity
      || agentInfo?.info?.conversation_activity,
    )
    supportsActivityRef.current = supported
    if (supported) subscribeAll(conversationsRef.current)
  }, [agentInfo, subscribeAll])

  const mergeActivity = useCallback((list: Conversation[]) => {
    setActivity((previous) => {
      const next = { ...previous }
      let changed = false
      for (const conversation of list) {
        if (!conversation?.id) continue
        const running = Boolean(conversation.running)
        const waiting = Boolean(conversation.waiting_approval)
        const current = next[conversation.id]
        if (running || waiting) {
          if (current?.running === running && current?.waiting === waiting) continue
          next[conversation.id] = { running, waiting }
          changed = true
        } else if (current) {
          delete next[conversation.id]
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [])

  const upsertConversation = useCallback((conversation: Conversation) => {
    if (!conversation?.id) return
    setConversations((previous) => {
      const index = previous.findIndex((item) => item.id === conversation.id)
      const next = index >= 0 ? [...previous] : [conversation, ...previous]
      if (index >= 0) next[index] = { ...next[index], ...conversation }
      next.sort((left, right) => (right.updated_at || 0) - (left.updated_at || 0))
      return next
    })
  }, [])

  /** 会话已绑定客户端但缺少/过期真实目录时（旧会话、P2P 异步解析），补齐到会话上。 */
  const syncConversationClientDir = useCallback(
    async (
      conversation: Conversation | null,
      target: string | null,
      dir: string | null,
    ): Promise<Conversation | null> => {
      if (!conversation || !target || !dir) return conversation
      if ((conversation.client_dir || null) === dir) return conversation
      try {
        const updated = await agentApi.updateSettings(conversation.id, { client_dir: dir })
        upsertConversation(updated)
        if (currentIdRef.current === updated.id) setCurrentConv(updated)
        return updated
      } catch {
        return conversation
      }
    },
    [upsertConversation],
  )

  /** 历史快照的唯一落地点：缓存恢复、WS 回放、REST 兜底都走这里。 */
  const applyHistory = useCallback(
    (history: History, options?: { force?: boolean }) => {
      const conversation = history.conversation
      if (!conversation || conversation.id !== currentIdRef.current) return
      const nextMessages = history.messages || []
      const nextTools = history.tool_calls || []
      const nextTasks = history.background_tasks || []
      const nextApprovals = history.pending_approvals || []
      const nextResolved = history.approvals || []
      const signature = historySignature(history)
      const cached = historyCacheRef.current.get(conversation.id)
      // 快照和当前渲染完全一致时只同步会话元数据，避免后台刷新造成整屏重绘。
      const same = !options?.force
        && loadedIdRef.current === conversation.id
        && cached?.signature === signature
      setCurrentConv((previous) => {
        if (!previous || previous.id !== conversation.id) return conversation
        // 缓存里的会话元数据可能比列表旧，别把新标题/状态覆盖回去。
        const previousAt = Number(previous.updated_at) || 0
        const incomingAt = Number(conversation.updated_at) || 0
        return incomingAt >= previousAt ? { ...previous, ...conversation } : previous
      })
      if (!same) {
        setMessages(nextMessages)
        seenRef.current = new Set(nextMessages.map((item) => item.id))
        streamingRef.current = {}
        setStreaming({})
        setTools(nextTools)
        setBackgroundTasks(nextTasks)
        taskStatusRef.current = Object.fromEntries(
          nextTasks.map((task) => [task.task_id, task.status]),
        )
        setPendingApprovals(nextApprovals)
        setResolvedApprovals(nextResolved)
        setContextUsage((history.context_usage as ContextUsage | undefined) ?? null)
        setTurnUsage((history.last_usage as TurnUsage | undefined) ?? null)
      }
      loadedIdRef.current = conversation.id
      const running = Boolean(conversation.running)
      const waiting = Boolean(
        conversation.waiting_approval
        || nextApprovals.length > 0,
      )
      setBusy(running)
      setStatus(running ? (waiting ? 'waiting_approval' : 'running') : 'idle')
      setConversationActivity(conversation.id, { running, waiting })
      setHistoryLoading(false)
      clearHistoryFallback()
      historyCacheRef.current.set(conversation.id, {
        history: {
          conversation,
          messages: nextMessages,
          tool_calls: nextTools,
          background_tasks: nextTasks,
          pending_approvals: nextApprovals,
          approvals: nextResolved,
          context_usage: history.context_usage,
          last_usage: history.last_usage,
        },
        signature,
        at: Date.now(),
        dirty: false,
      })
      trimHistoryCache(historyCacheRef.current)
    },
    [clearHistoryFallback, setConversationActivity, setPendingApprovals],
  )

  /** 新建会话时先放一份空历史，避免首次切入再要一次全量快照。 */
  const seedCachedHistory = useCallback((conversation: Conversation) => {
    const history: History = {
      conversation,
      messages: [],
      tool_calls: [],
      background_tasks: [],
      pending_approvals: [],
      approvals: [],
    }
    historyCacheRef.current.set(conversation.id, {
      history,
      signature: historySignature(history),
      at: Date.now(),
      dirty: false,
    })
    trimHistoryCache(historyCacheRef.current)
  }, [])

  const fetchHistoryViaRest = useCallback(
    async (conversationId: string) => {
      try {
        const history = await agentApi.history(conversationId)
        if (currentIdRef.current !== conversationId) return
        applyHistory(history, { force: true })
      } catch (reason) {
        if (currentIdRef.current !== conversationId) return
        setError(errorText(reason))
        setHistoryLoading(false)
        clearHistoryFallback()
      }
    },
    [applyHistory, clearHistoryFallback],
  )

  const resetConversationState = useCallback(() => {
    const activeId = currentIdRef.current
    if (activeId) {
      const stored = readLastConversation(username)
      if (stored?.id === activeId) clearLastConversation(username)
    }
    subscribeConversation(null)
    currentIdRef.current = null
    loadedIdRef.current = null
    setCurrentId(null)
    setCurrentConv(null)
    setMessages([])
    seenRef.current = new Set()
    streamingRef.current = {}
    setStreaming({})
    setTools([])
    setBackgroundTasks([])
    taskStatusRef.current = {}
    setPendingApprovals([])
    setResolvedApprovals([])
    setContextUsage(null)
    setTurnUsage(null)
    setError(null)
    setHistoryLoading(false)
    clearHistoryFallback()
    syncHash(null, contextPath)
  }, [clearHistoryFallback, contextPath, setPendingApprovals, subscribeConversation, syncHash, username])

  const finalizeStreaming = useCallback((messageId: number) => {
    const entry = streamingRef.current[String(messageId)]
    if (!entry) return
    const next = { ...streamingRef.current }
    delete next[String(messageId)]
    streamingRef.current = next
    setStreaming(next)

    if (!entry.text) return
    if (seenRef.current.has(messageId)) return
    seenRef.current.add(messageId)
    const activeId = currentIdRef.current
    if (!activeId) return
    setMessages((previous) => [
      ...previous,
      {
        id: messageId,
        conversation_id: activeId,
        seq: 0,
        role: 'assistant',
        kind: entry.kind === 'thinking' ? 'thinking' : 'text',
        content: { text: entry.text },
        complete: true,
        created_at: entry.started_at || Date.now(),
      },
    ])
  }, [])

  /** 切到正在输出的会话时历史里可能已有一条未完成的草稿消息，用它初始化流式块。 */
  const seedStreamingFromMessage = useCallback(
    (key: string, kind: string): StreamingBlock | null => {
      const existing = streamingRef.current[key]
      if (existing) return existing
      const message = messagesRef.current.find((item) => String(item.id) === key)
      if (!message || message.complete !== false) return null
      const seeded: StreamingBlock = {
        kind: message.kind === 'thinking' ? 'thinking' : kind || 'text',
        text: message.content?.text || '',
        started_at: message.created_at || Date.now(),
      }
      streamingRef.current = { ...streamingRef.current, [key]: seeded }
      setStreaming(streamingRef.current)
      setMessages((previous) => previous.filter((item) => String(item.id) !== key))
      return seeded
    },
    [],
  )

  /** 回合结束后若还留着未完成的草稿，用服务端历史纠正（防止切换会话造成截断）。 */
  const reconcileCurrentHistory = useCallback(async () => {
    const id = currentIdRef.current
    if (!id) return
    if (!messagesRef.current.some(
      (item) => item.role === 'assistant' && item.complete === false,
    )) return
    try {
      const history = await agentApi.history(id)
      if (currentIdRef.current !== id) return
      applyHistory(history, { force: true })
    } catch {
      // 纠正失败时保持现状，下一回合会继续覆盖。
    }
  }, [applyHistory])

  /** 执行 8805 下发的客户端 AI 本机工具调用，并把结果回传。 */
  const runClientToolCall = useCallback(async (body: Record<string, unknown>) => {
    const callId = String(body.call_id || '')
    if (!callId) return
    const tool = String(body.tool || '')
    const args = (body.args && typeof body.args === 'object' ? body.args : {}) as Record<string, unknown>
    const target = String(body.target || 'local')
    const timeoutMs = Math.max(30000, Number(body.timeout_ms) || 90000)
    let payload: { ok: boolean; result?: unknown; error?: string }
    try {
      if (!target || target === 'local') {
        const bridge = window.dragonDesktop
        if (!bridge?.aiTool) {
          throw new Error(
            bridge?.isDesktop
              ? '当前桌面客户端版本不支持本机 AI 工具，请更新桌面客户端'
              : '本地 AI 只能控制当前这台电脑，请在电脑客户端中使用',
          )
        }
        const response = await bridge.aiTool(tool, args)
        payload = response && typeof response === 'object'
          ? { ok: Boolean(response.ok), result: response.result, error: response.error }
          : { ok: false, error: '本机工具返回异常' }
      } else {
        const response = await requestP2PRemote<{
          ok?: boolean
          result?: unknown
          error?: string
        }>(target, 'ai.tool', { tool, args }, timeoutMs)
        payload = response && typeof response === 'object'
          ? { ok: response.ok !== false, result: response.result, error: response.error }
          : { ok: true, result: response }
      }
    } catch (reason) {
      payload = { ok: false, error: reason instanceof Error ? reason.message : String(reason) }
    }
    sendRef.current('agent_client_tool_result', {
      call_id: callId,
      ok: payload.ok,
      result: payload.result,
      error: payload.error,
    })
  }, [])

  const handleEvent = useCallback(
    (tag: string, body: Record<string, unknown>) => {
      const activeId = currentIdRef.current
      const conversationId = String(body.conversation_id || '')
      const belongs = !body.conversation_id || body.conversation_id === activeId
      // 非当前会话发生了变化：缓存先标记为脏，下次切入时静默刷新。
      if (conversationId && conversationId !== activeId && tag !== 'pong') {
        const cached = historyCacheRef.current.get(conversationId)
        if (cached) cached.dirty = true
      }

      switch (tag) {
        case 'agent_hello': {
          // 服务端把模型/工作空间/是否 SuperAdmin 等信息放在 info 里，这里展开到顶层并保留合并。
          const nested = (
            body.info && typeof body.info === 'object' ? body.info : {}
          ) as Record<string, unknown>
          setAgentInfo((previous) => ({
            ...(previous || {}),
            ...nested,
            ...body,
            info: { ...(previous?.info || {}), ...nested },
          }) as AgentInfo)
          break
        }
        case 'agent_conversations': {
          const list = (body.conversations as Conversation[]) || []
          setConversations(list)
          mergeActivity(list)
          break
        }
        case 'agent_conversation_created':
          upsertConversation(body as unknown as Conversation)
          if (conversationId) subscribeConversation(conversationId)
          break
        case 'agent_conversation_updated': {
          const updated = body as unknown as Conversation
          upsertConversation(updated)
          if (updated.id === activeId && updated.plan_mode !== undefined) {
            // 计划获批后后端会关闭计划模式，同步回输入栏开关。
            setCurrentConv((previous) => (
              previous ? { ...previous, plan_mode: updated.plan_mode } : updated
            ))
          }
          if (updated.id === activeId && updated.title) {
            // AI 自动命名或手动改名后，同步标题栏。
            setCurrentConv((previous) => (
              previous ? { ...previous, title: updated.title } : updated
            ))
          }
          // 只有带运行状态的会话更新才同步列表圈圈，避免普通重命名清掉状态。
          if (updated.running !== undefined || updated.waiting_approval !== undefined) {
            mergeActivity([updated])
          }
          break
        }
        case 'agent_conversation_deleted':
          setConversations((previous) =>
            previous.filter((item) => item.id !== body.conversation_id),
          )
          if (conversationId) {
            subscribedRef.current.delete(conversationId)
            historyCacheRef.current.delete(conversationId)
            setConversationActivity(conversationId, {}, true)
          }
          if (body.conversation_id === activeId) resetConversationState()
          break
        case 'agent_history': {
          applyHistory(body as unknown as History)
          break
        }
        case 'agent_turn_started':
          if (conversationId) {
            stoppedRef.current.delete(conversationId)
            setConversationActivity(conversationId, { running: true })
          }
          if (!belongs) break
          setBusy(true)
          setStatus('running')
          setError(null)
          setTurnUsage(null)
          break
        case 'agent_status': {
          const nextStatus = String(body.status || 'idle')
          if (conversationId) {
            setConversationActivity(conversationId, { running: nextStatus !== 'idle' })
          }
          if (!belongs) break
          setStatus(nextStatus)
          break
        }
        case 'agent_block_start': {
          if (!belongs) return
          const key = String(body.message_id ?? '')
          if (!key) return
          const seeded = seedStreamingFromMessage(key, String(body.kind || 'text'))
          if (seeded) break
          const next = {
            ...streamingRef.current,
            [key]: {
              kind: String(body.kind || 'text'),
              text: '',
              started_at: Date.now(),
            },
          }
          streamingRef.current = next
          setStreaming(next)
          break
        }
        case 'agent_delta': {
          if (!belongs) return
          const key = String(body.message_id ?? '')
          if (!key) return
          const current = seedStreamingFromMessage(key, String(body.kind || 'text'))
            || streamingRef.current[key]
            || {
              kind: String(body.kind || 'text'),
              text: '',
              started_at: Date.now(),
            }
          const next = {
            ...streamingRef.current,
            [key]: { ...current, text: current.text + String(body.delta || '') },
          }
          streamingRef.current = next
          setStreaming(next)
          break
        }
        case 'agent_block_stop':
          if (!belongs) return
          finalizeStreaming(Number(body.message_id))
          break
        case 'agent_message': {
          const item = body as unknown as Message
          if (!item || item.id == null) return
          if (item.conversation_id && item.conversation_id !== activeId) return
          if (seenRef.current.has(item.id)) return
          seenRef.current.add(item.id)
          setMessages((previous) => [...previous, item])
          break
        }
        case 'agent_tool_use': {
          if (!belongs) return
          const tool: ToolCall = {
            tool_use_id: String(body.tool_use_id || ''),
            tool_name: String(body.name || 'tool'),
            input: (body.input as Record<string, unknown>) || {},
            status: 'running',
            risk_level: (body.risk_level as string) || null,
            started_at: Date.now(),
          }
          if (!tool.tool_use_id) return
          setTools((previous) => {
            const index = previous.findIndex((item) => item.tool_use_id === tool.tool_use_id)
            if (index < 0) return [...previous, tool]
            const next = [...previous]
            next[index] = { ...next[index], ...tool }
            return next
          })
          break
        }
        case 'agent_tool_result': {
          if (!belongs) return
          const id = String(body.tool_use_id || '')
          setTools((previous) =>
            previous.map((item) =>
              item.tool_use_id === id
                ? {
                    ...item,
                    status: String(body.status || 'done'),
                    error: body.is_error ? String(body.content || t('执行失败')) : null,
                    result: { content: String(body.content || '') },
                    finished_at: Date.now(),
                  }
                : item,
            ),
          )
          break
        }
        case 'agent_task_started':
        case 'agent_task_progress':
        case 'agent_task_updated': {
          const task = body as unknown as BackgroundTask
          if (!task?.task_id) break
          const taskId = task.task_id
          const taskConversationId = String(task.conversation_id || conversationId || '')
          const previousStatus = taskStatusRef.current[taskId]
          const wasTerminal = previousStatus
            ? !isBackgroundTaskActive({ task_id: taskId, status: previousStatus })
            : false
          const isTerminal = !isBackgroundTaskActive(task)
          taskStatusRef.current[taskId] = task.status
          if (!belongs) {
            const cached = historyCacheRef.current.get(taskConversationId)
            if (cached) cached.dirty = true
            if (tag !== 'agent_task_updated' || !isTerminal || wasTerminal) break
          } else {
            setBackgroundTasks((previous) => {
              const index = previous.findIndex((item) => item.task_id === taskId)
              if (index < 0) return [...previous, task]
              const next = [...previous]
              next[index] = { ...next[index], ...task }
              return next
            })
            if (tag !== 'agent_task_updated' || !isTerminal || wasTerminal) break
          }
          const description = task.description || task.tool_use_id || taskId
          const otherTitle = !belongs
            ? conversationsRef.current.find((item) => item.id === taskConversationId)?.title
            : ''
          const label = otherTitle ? `「${otherTitle}」${description}` : description
          const normalized = String(task.status || '').toLowerCase()
          if (normalized === 'completed') {
            message.success(t('后台任务已完成：{{description}}', { description: label }))
          } else if (normalized === 'failed') {
            message.error(t('后台任务失败：{{description}}', { description: label }))
          } else if (normalized === 'interrupted') {
            message.warning(t('后台任务已中断：{{description}}', { description: label }))
          } else {
            message.warning(t('后台任务已停止：{{description}}', { description: label }))
          }
          break
        }
        case 'agent_approval_request': {
          const approval = body as unknown as Approval
          const approvalConversation = String(
            approval?.conversation_id || conversationId || '',
          )
          if (approvalConversation) {
            setConversationActivity(approvalConversation, {
              running: true,
              waiting: true,
            })
          }
          if (!approval?.approval_id) return
          // AI 提问需要用户回答时也响一次，后台会话同样提醒。
          const isQuestion = approval.kind === 'question'
            || approval.tool_name === 'AskUserQuestion'
          if (
            isQuestion &&
            turnSoundRef.current &&
            !soundedQuestionsRef.current.has(approval.approval_id)
          ) {
            soundedQuestionsRef.current.add(approval.approval_id)
            playTurnSound()
          }
          if (!belongs) return
          if (
            !approvalsRef.current.some(
              (item) => (item.id || item.approval_id) === approval.approval_id,
            )
          ) {
            setPendingApprovals([...approvalsRef.current, approval])
          }
          break
        }
        case 'agent_approval_resolved': {
          if (conversationId) {
            setConversationActivity(conversationId, { waiting: false })
          }
          const approvalKey = String(body.approval_id || '')
          const target = approvalsRef.current.find(
            (item) => (item.id || item.approval_id) === approvalKey,
          )
          if (belongs && target && approvalKey) {
            // 已处理的提问/计划继续留在时间线里，只读展示用户的选择。
            const resolved: Approval = {
              ...target,
              status: String(body.status || 'allowed'),
              decision: body.decision ? String(body.decision) : target.decision,
              answers: (body.answers as QuestionAnswers | undefined) ?? target.answers,
              decided_by: body.decided_by ? String(body.decided_by) : target.decided_by,
              note: body.note ? String(body.note) : target.note,
              decided_at: Date.now(),
            }
            setResolvedApprovals((previous) => {
              const index = previous.findIndex(
                (item) => (item.id || item.approval_id) === approvalKey,
              )
              if (index < 0) return [...previous, resolved]
              const next = [...previous]
              next[index] = { ...next[index], ...resolved }
              return next
            })
          }
          const nextPending = approvalsRef.current.filter(
            (item) => (item.id || item.approval_id) !== body.approval_id,
          )
          setPendingApprovals(nextPending)
          break
        }
        case 'agent_turn_complete': {
          // 手动停止的回合不响不发提示；后台会话完成也提醒，切走时也能知道跑完了。
          const stoppedByUser = conversationId
            ? stoppedRef.current.delete(conversationId)
            : false
          if (!stoppedByUser) {
            if (turnSoundRef.current) playTurnSound()
            const targetId = conversationId || currentIdRef.current || ''
            if (targetId) {
              const target = conversationsRef.current.find((item) => item.id === targetId)
                || (currentConvRef.current?.id === targetId ? currentConvRef.current : null)
              useTurnNoticeStore.getState().show({
                conversationId: targetId,
                conversationTitle: target?.title || '',
                onOpen: () => openConversationRef.current(targetId),
              })
            }
          }
          if (conversationId) {
            setConversationActivity(conversationId, {
              running: false,
              waiting: false,
            })
          }
          if (!belongs) {
            // 后台会话结束后刷新列表，更新耗时/费用并清除运行状态。
            void agentApi
              .conversations()
              .then((list) => {
                setConversations(list)
                mergeActivity(list)
              })
              .catch(() => undefined)
            break
          }
          setBusy(false)
          setStatus('idle')
          void reconcileCurrentHistory()
          void agentApi
            .conversations()
            .then((list) => {
              setConversations(list)
              mergeActivity(list)
            })
            .catch(() => undefined)
          break
        }
        case 'agent_error': {
          const text = String(body.message || t('AI 请求失败'))
          if (!belongs) {
            // 后台会话出错时给个提示，避免用户切走后不知道任务已经失败。
            const title = conversationsRef.current.find(
              (item) => item.id === conversationId,
            )?.title
            message.error(title ? `「${title}」${text}` : text)
            break
          }
          setError(text)
          message.error(text)
          break
        }
        case 'agent_usage':
          if (!belongs) break
          setTurnUsage(body as unknown as TurnUsage)
          break
        case 'agent_context_usage':
          if (!belongs) break
          setContextUsage(body as ContextUsage)
          break
        case 'agent_client_tool_call':
          void runClientToolCall(body)
          break
        case 'pong':
          break
        default:
          break
      }
    },
    [
      applyHistory, finalizeStreaming, mergeActivity, message,
      reconcileCurrentHistory, resetConversationState, runClientToolCall,
      seedStreamingFromMessage, setConversationActivity, setPendingApprovals,
      subscribeConversation, t, upsertConversation,
    ],
  )

  const socket = useAgentSocket(handleEvent)
  useEffect(() => {
    sendRef.current = socket.send
  }, [socket.send])

  // 向 8805 上报当前窗口的在线画像：正在查看的会话 + 是否桌面客户端，
  // 客户端 AI 工具据此选择正确的执行窗口（本地 AI 只交给电脑客户端）。
  useEffect(() => {
    if (!socket.connected) return
    const me = p2pClient.getMe()
    const bridge = window.dragonDesktop
    sendRef.current('agent_presence', {
      conversation_id: currentIdRef.current || null,
      has_desktop: Boolean(bridge?.aiTool),
      platform: me?.platform || (bridge?.isDesktop ? 'desktop' : 'web'),
      device_id: me?.id || '',
      device_name: me?.name || bridge?.getDeviceName?.() || '',
    })
  }, [socket.connected, currentId])

  useEffect(() => {
    if (!socket.connected) {
      // 断线后服务端订阅已丢失，重连时需要重新订阅所有会话。
      subscribedRef.current = new Set()
      return
    }
    if (supportsActivityRef.current) {
      for (const conversation of conversationsRef.current) {
        subscribeConversation(conversation.id)
      }
    }
    const activeId = currentIdRef.current
    // 当前会话重新订阅时回放历史，补齐断线期间的输出。
    if (activeId) subscribeConversation(activeId, true)
  }, [socket.connected, subscribeConversation])

  const selectConversation = useCallback(
    (conversation: Conversation) => {
      // 重复点击已加载完成的当前会话不重新加载；加载失败时允许再点一次重试。
      if (
        conversation.id === currentIdRef.current
        && loadedIdRef.current === conversation.id
      ) {
        if (isMobile) setSidebarOpen(false)
        return
      }
      currentIdRef.current = conversation.id
      setCurrentId(conversation.id)
      setCurrentConv(conversation)
      setPendingApprovals([])
      setResolvedApprovals([])
      setBackgroundTasks([])
      taskStatusRef.current = {}
      setContextUsage(null)
      setTurnUsage(null)
      setError(null)
      // 新会话从底部开始，不沿用上一个会话“用户已上翻”的状态。
      setAutoScroll(true)
      // 立即反映目标会话的运行状态，避免从运行中的会话切走时仍显示“停止”。
      const knownRunning = Boolean(conversation.running)
      setBusy(knownRunning)
      setStatus(
        knownRunning
          ? (conversation.waiting_approval ? 'waiting_approval' : 'running')
          : 'idle',
      )
      if (knownRunning) setConversationActivity(conversation.id, { running: true })
      const nextContext = conversation.context_path
        || (contextPathProp !== undefined ? contextPathProp || null : contextPath)
        || null
      setContextPath(nextContext)
      syncHash(conversation.id, nextContext)
      writeLastConversation(username, {
        id: conversation.id,
        // 记住对话自己的工作目录：只有和当前浏览目录一致时，切回视图才恢复它。
        browse: contextPathProp !== undefined ? conversation.context_path || null : null,
      })
      if (isMobile) setSidebarOpen(false)

      const cached = historyCacheRef.current.get(conversation.id)
      if (cached) {
        // 缓存先秒开，后台再静默校验。
        applyHistory(cached.history)
      } else {
        setHistoryLoading(true)
      }

      const fresh = Boolean(
        cached
        && !cached.dirty
        && Date.now() - cached.at < HISTORY_TTL_MS
        && !knownRunning,
      )
      if (fresh) {
        // 缓存足够新：只确保订阅，不再拉全量历史。
        subscribeConversation(conversation.id)
        return
      }

      // 原子“订阅 + 历史快照”，避免 REST 与 WebSocket 各加载一遍。
      clearHistoryFallback()
      const sent = subscribeConversation(conversation.id, true)
      if (!sent) {
        void fetchHistoryViaRest(conversation.id)
        return
      }
      historyFallbackTimerRef.current = window.setTimeout(() => {
        historyFallbackTimerRef.current = null
        if (currentIdRef.current !== conversation.id) return
        if (loadedIdRef.current === conversation.id) return
        void fetchHistoryViaRest(conversation.id)
      }, HISTORY_FALLBACK_MS)
    },
    [
      applyHistory, clearHistoryFallback, contextPath, contextPathProp,
      fetchHistoryViaRest, isMobile, setConversationActivity, setPendingApprovals,
      subscribeConversation, syncHash, username,
    ],
  )

  /** 点击“AI 任务已完成”提示：定位到对应对话，并让主界面切回聊天视图。 */
  const openConversationFromNotice = useCallback(async (conversationId: string) => {
    const targetId = conversationId || currentIdRef.current
    if (!targetId) return
    setSettingsOpen(false)
    setSidebarOpen(false)
    let conversation = conversationsRef.current.find((item) => item.id === targetId)
      || (currentConvRef.current?.id === targetId ? currentConvRef.current : null)
    if (!conversation) {
      try {
        const list = await agentApi.conversations()
        conversationsRef.current = list
        setConversations(list)
        mergeActivity(list)
        subscribeAll(list)
        conversation = list.find((item) => item.id === targetId) || null
      } catch (reason) {
        message.error(t('加载对话失败：{{message}}', { message: errorText(reason) }))
        return
      }
    }
    if (!conversation) {
      message.warning(t('对话不存在或已被删除'))
      return
    }
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      try {
        await document.exitFullscreen()
      } catch {
        // 退出全屏失败时仍继续切换视图
      }
    }
    if (!active) skipContextSyncRef.current = conversation.id
    onShowConversation?.(conversation)
    selectConversation(conversation)
  }, [active, mergeActivity, message, onShowConversation, selectConversation, subscribeAll, t])

  useEffect(() => {
    openConversationRef.current = (conversationId: string) => {
      void openConversationFromNotice(conversationId)
    }
  }, [openConversationFromNotice])

  useEffect(() => () => {
    // 聊天页卸载（如退出登录）后清掉残留的完成提示，避免点击无响应。
    useTurnNoticeStore.getState().dismiss()
  }, [])

  useEffect(() => {
    if (bootRef.current) return
    bootRef.current = true
    void (async () => {
      try {
        const list = await agentApi.conversations()
        setConversations(list)
        mergeActivity(list)
        subscribeAll(list)
        const searchParams = manageHash ? new URLSearchParams(window.location.search) : null
        const queryConv = searchParams?.get('conv') || null
        const hashId = readHashId() || queryConv
        // 独立对话窗口 ?chatWindow=1&new=1：停留在空白新对话，由第一次发送时创建会话。
        const startBlank =
          manageHash
          && !readHashId()
          && !queryConv
          && searchParams?.get('new') === '1'
        if (startBlank) return
        const stored = readLastConversation(username)
        let target: Conversation | null =
          (hashId && list.find((item) => item.id === hashId)) || null
        // 从其他视图切回来时恢复上次打开的对话；必须和当前「目录 + 机器」来源一致。
        if (!target && stored) {
          const storedConv = list.find((item) => item.id === stored.id) || null
          if (storedConv && matchesLocation(storedConv, locationPath, locationTarget)) {
            target = storedConv
          }
        }
        const hasLocation = Boolean(locationPath) || Boolean(locationTarget)
        if (!target && hasLocation) {
          target =
            list.find((item) => matchesLocation(item, locationPath, locationTarget)) || null
          if (!target) {
            const created = await agentApi.createConversation(
              contextTitle(locationPath), locationPath, locationTarget, locationClientDir,
            )
            upsertConversation(created)
            subscribeConversation(created.id)
            target = created
          }
        }
        if (!target) target = list[0] || null
        if (target && locationTarget && locationClientDir
          && matchesLocation(target, locationPath, locationTarget)) {
          target = await syncConversationClientDir(target, locationTarget, locationClientDir)
        }
        if (target) await selectConversation(target)
      } catch (reason) {
        setError(t('加载对话失败：{{message}}', { message: errorText(reason) }))
      }
    })()
  }, [
    contextPath, contextPathProp, locationClientDir, locationPath, locationTarget, manageHash,
    mergeActivity, selectConversation, subscribeAll, subscribeConversation,
    syncConversationClientDir, upsertConversation, username,
  ])

  // 进入聊天视图、或切换目录/机器来源时，确保当前对话 = 当前「目录 + 机器」来源。
  // 一致就保留；不一致时复用该来源已有的对话，没有则新建并绑定创建时的机器。
  const activeRef = useRef(active)
  const browseKeyRef = useRef<string>(
    `${contextPathProp ?? ''}\u0000${clientTargetProp ?? ''}\u0000${clientDirProp ?? ''}`,
  )
  // 目录切换是异步的；只让最后一次切换生效。不能依赖 effect cleanup，
  // 因为上下文状态更新会重建 selectConversation，触发无关的 effect 重跑。
  const switchSeqRef = useRef(0)
  useEffect(() => {
    const becameActive = active && !activeRef.current
    activeRef.current = active
    if (contextPathProp === undefined) return
    const browse = contextPathProp || null
    const bindTarget = clientTargetProp !== undefined
      ? clientTargetProp || null
      : deriveClientTarget(browse)
    const browseClientDir = clientDirProp !== undefined
      ? clientDirProp || null
      : deriveClientDir(browse, bindTarget)
    const key = `${browse ?? ''}\u0000${bindTarget ?? ''}\u0000${browseClientDir ?? ''}`
    // 云盘目录没有机器绑定但仍有目录上下文；两者都没有时保持当前对话。
    if (!browse && !bindTarget) {
      browseKeyRef.current = key
      return
    }
    if (!active) {
      // 隐藏期间只记录来源，重新进入时再校验对话，避免后台无谓切换。
      browseKeyRef.current = key
      return
    }
    const locationChanged = browseKeyRef.current !== key
    browseKeyRef.current = key
    if (!becameActive && !locationChanged) return
    const current = currentConvRef.current
    // 从完成提示返回指定对话时，保留目标对话，不被当前来源的自动切换覆盖。
    const returningId = skipContextSyncRef.current
    if (returningId) {
      skipContextSyncRef.current = null
      if (current?.id === returningId) return
    }
    if (current && matchesLocation(current, browse, bindTarget)) {
      if (bindTarget && browseClientDir) {
        void syncConversationClientDir(current, bindTarget, browseClientDir)
      }
      return
    }
    // 首次挂载由 boot 流程负责选择会话，这里不并发创建。
    if (!current && !currentIdRef.current) return
    const seq = ++switchSeqRef.current
    void (async () => {
      try {
        const list = await agentApi.conversations()
        if (switchSeqRef.current !== seq) return
        setConversations(list)
        mergeActivity(list)
        subscribeAll(list)
        let target =
          list.find((item) => matchesLocation(item, browse, bindTarget)) || null
        if (!target) {
          const created = await agentApi.createConversation(
            contextTitle(browse), browse, bindTarget, browseClientDir,
          )
          if (switchSeqRef.current !== seq) return
          upsertConversation(created)
          subscribeConversation(created.id)
          target = created
        } else if (bindTarget && browseClientDir) {
          target = await syncConversationClientDir(target, bindTarget, browseClientDir)
          if (switchSeqRef.current !== seq) return
        }
        if (target) await selectConversation(target)
      } catch (reason) {
        if (switchSeqRef.current === seq) {
          setError(t('加载对话失败：{{message}}', { message: errorText(reason) }))
        }
      }
    })()
  }, [
    active, clientDirProp, clientTargetProp, contextPathProp, mergeActivity, selectConversation,
    subscribeAll, subscribeConversation, syncConversationClientDir, upsertConversation,
  ])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data
      if (!data || typeof data !== 'object') return
      if (data.type === 'dragon-chat:context' && typeof data.path === 'string') {
        setContextPath(data.path)
      }
      if (data.type === 'dragon-chat:send' && typeof data.text === 'string') {
        setDraft(data.text)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  const createConversation = useCallback(async () => {
    try {
      const conversation = await agentApi.createConversation(
        contextTitle(locationPath), locationPath, locationTarget, locationClientDir,
      )
      upsertConversation(conversation)
      seedCachedHistory(conversation)
      await selectConversation(conversation)
      setDraft('')
      setAttachments([])
    } catch (reason) {
      message.error(t('新建对话失败：{{message}}', { message: errorText(reason) }))
    }
  }, [
    locationClientDir, locationPath, locationTarget, message, seedCachedHistory,
    selectConversation, upsertConversation,
  ])

  /** AI 在聊天里推送的 APK：确认后下载到手机 Download 并唤起安装器。 */
  const installApkFromChat = useCallback((path: string, name: string) => {
    if (!window.DragonAndroid?.downloadAndInstallApk) {
      // 浏览器/桌面端没有安装能力，退回普通下载。
      window.open(webdavUrl(path), '_blank', 'noopener')
      return
    }
    modal.confirm({
      title: t('下载并安装 APK？'),
      content: t('「{{name}}」会下载到手机 Download 目录，完成后自动打开系统安装器。', {
        name,
      }),
      okText: t('下载并安装'),
      cancelText: t('取消'),
      onOk: () => {
        let timer: number | undefined
        const finish = (ok: boolean, text?: string) => {
          if (timer !== undefined) window.clearTimeout(timer)
          timer = undefined
          delete window.__dragonApkProgress
          delete window.__dragonApkResult
          setChatApkTask(null)
          if (ok) message.success(t('下载完成，正在打开安装器'))
          else message.error(text || t('下载安装包失败'))
        }
        window.__dragonApkProgress = (percent) => {
          const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)))
          setChatApkTask((current) => (current ? { ...current, percent: value } : current))
        }
        window.__dragonApkResult = (ok, text) => finish(ok, text)
        setChatApkTask({ name, percent: 0 })
        let started = false
        try {
          // 必须通过 DragonAndroid 对象调用，Java 桥方法不能脱离注入对象执行。
          started = window.DragonAndroid?.downloadAndInstallApk?.(
            webdavUrl(path),
            name,
          ) ?? false
        } catch (error) {
          finish(false, error instanceof Error ? error.message : String(error))
          return
        }
        if (!started) {
          finish(false, t('无法开始下载，请先在设置里允许安装未知应用'))
          return
        }
        timer = window.setTimeout(
          () => finish(false, t('下载没有开始，请重试')),
          20000,
        )
      },
    })
  }, [message, modal])

  const sendMessage = useCallback(async () => {
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    if (!socket.connected) {
      message.warning(t('AI 服务正在连接，请稍候'))
      return
    }
    // 真实点击里预热 AudioContext，回合结束（异步）时才能正常出声。
    unlockTurnSound()
    setSending(true)
    try {
      let conversationId = currentIdRef.current
      let created: Conversation | null = null
      if (!conversationId) {
        created = await agentApi.createConversation(
          contextTitle(locationPath), locationPath, locationTarget, locationClientDir,
        )
        conversationId = created.id
        currentIdRef.current = created.id
        loadedIdRef.current = created.id
        setCurrentId(created.id)
        setCurrentConv(created)
        seedCachedHistory(created)
        syncHash(created.id, locationPath)
        subscribeConversation(created.id)
      }
      // 原始要求存进消息记录；当前目录上下文由服务端附加给模型。
      const ok = sendRef.current('agent_send', {
        conversation_id: conversationId,
        text,
        attachments: attachments.map((item) => ({
          stored_name: item.stored_name,
          name: item.name,
        })),
      })
      if (!ok) throw new Error(t('WebSocket 未连接'))
      // 发出第一条消息后会话才算有效（空会话不显示在列表里），这里立即补进列表。
      const known =
        created || conversationsRef.current.find((item) => item.id === conversationId)
      if (known) {
        upsertConversation({
          ...known,
          message_count: Math.max(1, Number(known.message_count) || 0),
        })
      }
      setDraft('')
      setAttachments([])
      setAutoScroll(true)
    } catch (reason) {
      message.error(t('发送失败：{{message}}', { message: errorText(reason) }))
    } finally {
      setSending(false)
    }
  }, [
    attachments, draft, locationClientDir, locationPath, locationTarget, message,
    seedCachedHistory, socket.connected, subscribeConversation, syncHash, upsertConversation,
  ])

  const stopTurn = useCallback(() => {
    if (!currentIdRef.current) return
    stoppedRef.current.add(currentIdRef.current)
    sendRef.current('agent_cancel', { conversation_id: currentIdRef.current })
  }, [])

  const stopBackgroundTask = useCallback((taskId: string) => {
    const conversationId = currentIdRef.current
    if (!conversationId || !taskId) return
    const ok = sendRef.current('agent_stop_task', {
      conversation_id: conversationId,
      task_id: taskId,
    })
    if (!ok) {
      message.error(t('连接已断开，无法停止后台任务'))
      return
    }
    message.info(t('正在停止后台任务…'))
  }, [message, t])

  const uploadFiles = useCallback(
    async (files: File[]) => {
      let added = 0
      for (const file of files) {
        try {
          const uploaded = await agentApi.upload(file)
          setAttachments((previous) => [...previous, uploaded])
          added += 1
        } catch (reason) {
          message.error(
            t('上传 {{name}} 失败：{{message}}', {
              name: file.name,
              message: errorText(reason),
            }),
          )
        }
      }
      if (added > 0) {
        message.success(t('已添加 {{count}} 个附件', { count: added }))
      }
    },
    [message, t],
  )

  // 聊天视图任意位置 Ctrl+V 粘贴文件（截图或从资源管理器复制的各类文件）都上传为附件。
  useEffect(() => {
    if (!active || settingsOpen) return
    const onPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target
      if (
        target instanceof Element
        && target.closest('.ant-modal-root, .ant-modal-wrap, .ant-drawer')
      ) {
        return
      }
      const files = clipboardFiles(event.clipboardData)
      if (!files.length) return
      event.preventDefault()
      message.loading({
        content: t('已粘贴 {{count}} 个文件，正在上传…', { count: files.length }),
        key: 'chat-paste',
        duration: 0,
      })
      void uploadFiles(files).finally(() => message.destroy('chat-paste'))
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [active, message, settingsOpen, t, uploadFiles])

  const decideApproval = useCallback(
    (approvalId: string, decision: string, answers?: QuestionAnswers) => {
      if (!approvalId) return
      const ok = sendRef.current('agent_approval_response', {
        approval_id: approvalId,
        decision,
        answers,
        note: decision === 'deny' ? t('用户在界面拒绝') : undefined,
      })
      if (!ok) {
        message.error(t('连接已断开，无法提交审批'))
        return
      }
      // 不要在这里抢先移除卡片：等 agent_approval_resolved 回来后再转成只读卡片，
      // 否则后续事件找不到原始问题/计划，卡片会直接消失。
    },
    [message, t],
  )

  const openSettings = useCallback((
    section?: 'runtime' | 'permission' | 'display' | 'directory' | 'prompt' | 'notify',
  ) => {
    if (!currentConv) {
      message.info(t('先创建或选择一个对话'))
      return
    }
    if (section) setSettingsSection(section)
    setSettingsModel(currentConv.model || '')
    setSettingsEffort(currentConv.effort || 'default')
    setSettingsMode(currentConv.permission_mode || 'default')
    setSettingsPlan(Boolean(currentConv.plan_mode))
    setSettingsOpen(true)
    setPromptLoading(true)
    void (async () => {
      try {
        const info = await getAgentPrompt()
        setPromptTemplate(info.template)
        setPromptText(info.is_custom ? info.prompt : info.template)
        setPromptIsCustom(info.is_custom)
      } catch (reason) {
        message.error(t('读取提示词失败：{{message}}', { message: errorText(reason) }))
      } finally {
        setPromptLoading(false)
      }
    })()
  }, [currentConv, message, t])

  const copyDirectory = useCallback(
    async (text: string) => {
      if (await copyText(text)) message.success(t('路径已复制'))
      else message.error(t('复制失败'))
    },
    [message, t],
  )

  const copyEnvironmentValue = useCallback(
    async (text: string, label: string) => {
      if (await copyText(text)) message.success(t('已复制{{label}}', { label }))
      else message.error(t('复制失败'))
    },
    [message, t],
  )

  const openDirectoryInFiles = useCallback(
    (path: string) => {
      if (!path) return
      setSettingsOpen(false)
      if (onOpenDirectory) {
        onOpenDirectory(path)
        return
      }
      window.location.assign(`/chat/#${encodeHashPath(path)}`)
    },
    [onOpenDirectory],
  )

  /** 点击 Header 标题：文件管理器的浏览目录归位到当前对话绑定的目录。 */
  const returnToConversationDirectory = useCallback(() => {
    const path = currentConvRef.current?.context_path || contextPath || ''
    if (!path) {
      message.info(t('当前对话没有绑定目录'))
      return
    }
    openDirectoryInFiles(path)
    message.success(t('已归位到目录：{{path}}', { path }))
  }, [contextPath, message, openDirectoryInFiles, t])

  /** 环境卡片点击：在文件管理器中打开目录（切到文件视图）；没有文件视图时退回保持聊天的目录切换。 */
  const browseDirectoryInFiles = useCallback(
    (path: string) => {
      if (!path) return
      setSettingsOpen(false)
      if (onOpenInFiles) {
        onOpenInFiles(path)
        return
      }
      if (onOpenDirectory) onOpenDirectory(path)
    },
    [onOpenDirectory, onOpenInFiles],
  )
  const canBrowseFiles = Boolean(onOpenInFiles || onOpenDirectory)

  /** 刷新可选的在线客户端列表。 */
  const refreshHostPeers = useCallback(async () => {
    setHostPickerLoading(true)
    try {
      const data = await listP2PPeers()
      const devices = Array.isArray(data.devices) ? data.devices : []
      setHostPeers(devices)
      const names: Record<string, string> = {}
      for (const device of devices) {
        if (device.id && device.name) names[device.id] = device.name
      }
      setDeviceNames((previous) => ({ ...previous, ...names }))
    } catch {
      // 网络/离线异常时保留已有列表。
    } finally {
      setHostPickerLoading(false)
    }
  }, [])

  const openHostPicker = useCallback(() => {
    if (!aiPrefs) {
      void getAgentPreferences()
        .then((value) => setAiPrefs(value))
        .catch(() => undefined)
    }
    void refreshHostPeers()
  }, [aiPrefs, refreshHostPeers])

  // 主机候选：服务器（需服务器 AI 权限）、本机（当前桌面客户端）与在线客户端（P2P）。
  const hostOptions = useMemo<ChatHostOption[]>(() => {
    const options: ChatHostOption[] = []
    const prefs = aiPrefs
    const serverAllowed = prefs ? Boolean(prefs.server_ai) : isSuperadmin
    if (serverAllowed) {
      options.push({
        key: 'server',
        label: t('服务器'),
        description: t('服务器主机工具与云盘文件'),
        target: null,
        kind: 'server',
        current: displayTarget === null,
      })
    }
    if (prefs?.local_ai && window.dragonDesktop?.aiTool) {
      options.push({
        key: 'local',
        label: t('本机'),
        description: t('当前电脑客户端'),
        target: 'local',
        kind: 'client',
        platform: 'desktop',
        online: true,
        current: displayTarget === 'local',
      })
    }
    if (prefs?.p2p_ai) {
      const selfId = p2pClient.getMe()?.id || ''
      const seen = new Set<string>()
      const peers = hostPeers
        .filter((device) => {
          if (!device?.id || device.id === selfId || seen.has(device.id)) return false
          seen.add(device.id)
          // 客户端 AI 只控制同账号设备。
          if (device.is_own === false) return false
          if (username && device.username && device.username !== username) return false
          return true
        })
        .sort(
          (a, b) =>
            Number(Boolean(b.online)) - Number(Boolean(a.online))
            || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'),
        )
      for (const device of peers) {
        const fallback = device.platform === 'android'
          ? t('我的手机')
          : device.platform === 'desktop'
            ? t('我的电脑')
            : t('未知设备')
        const name = device.name?.trim() || fallback
        const platformLabel = device.platform === 'android'
          ? t('手机')
          : device.platform === 'desktop'
            ? t('电脑')
            : device.platform === 'web'
              ? t('浏览器')
              : t('设备')
        options.push({
          key: device.id,
          label: name,
          description: `${platformLabel} · ${device.online ? t('在线') : t('离线')}`,
          target: device.id,
          kind: 'client',
          platform: device.platform,
          online: Boolean(device.online),
          disabled: !device.online,
          current: displayTarget === device.id,
        })
      }
    }
    return options
  }, [aiPrefs, displayTarget, hostPeers, isSuperadmin, t, username])

  /** 切换当前对话的执行主机（服务器 / 本机客户端 / 在线 P2P 设备）。 */
  const switchHost = useCallback(
    async (option: ChatHostOption) => {
      if (!currentConv) {
        message.info(t('先创建或选择一个对话'))
        return
      }
      if (busy) {
        message.info(t('当前回合仍在进行，请结束后再切换主机'))
        return
      }
      if (switchingHost) return
      const nextTarget = option.target
      const currentTarget = currentConv.client_target || null
      if (currentTarget === nextTarget) return
      const currentContext = currentConv.context_path || ''
      let nextContext: string | null
      let nextClientDir: string | null = null
      if (nextTarget === null) {
        const candidate = [currentContext, contextPath || ''].find(
          (path) => path && !isRemotePath(path) && !isDevicePath(path),
        ) || ''
        nextContext = candidate || '/'
      } else if (nextTarget === 'local') {
        // 切到本机时优先保留当前本机目录，避免丢掉用户正在浏览的文件夹。
        const localCandidate = [currentContext, contextPath || ''].find(
          (path) => path && isDevicePath(path),
        ) || DEVICE_ROOT
        nextContext = localCandidate
        nextClientDir = (
          localCandidate === contextPathProp && clientDirProp !== undefined
            ? clientDirProp || null
            : deriveClientDir(localCandidate, 'local')
        )
      } else {
        const parsed = isRemotePath(currentContext) ? parseRemotePath(currentContext) : null
        nextContext = parsed?.deviceId === nextTarget
          ? currentContext
          : buildRemotePath(nextTarget)
      }
      setSwitchingHost(true)
      try {
        const updated = await agentApi.updateSettings(currentConv.id, {
          client_target: nextTarget === null ? 'server' : nextTarget,
          context_path: nextContext,
          client_dir: nextClientDir,
        })
        upsertConversation(updated)
        setCurrentConv((previous) => ({ ...(previous || updated), ...updated }))
        if (contextPathProp === undefined) setContextPath(nextContext)
        // 嵌入式聊天：让文件管理器来源跟随目标主机，保持「目录 + 机器」绑定一致。
        if (onOpenDirectory) onOpenDirectory(nextContext || '/')
        message.success(t('已切换到 {{host}}', { host: option.label }))
      } catch (reason) {
        message.error(t('切换主机失败：{{message}}', { message: errorText(reason) }))
      } finally {
        setSwitchingHost(false)
      }
    },
    [
      busy, clientDirProp, contextPath, contextPathProp, currentConv, message,
      onOpenDirectory, switchingHost, t, upsertConversation,
    ],
  )

  /** 新对话页目录选择弹窗：按当前主机切换/绑定目录。 */
  const applyDirectoryChoice = useCallback(
    async (choice: ChatDirectoryChoice) => {
      setDirectoryPickerOpen(false)
      const target = displayTarget
      const nextContext = choice.contextPath
      const nextClientDir = target ? choice.clientDir : null
      if (!currentConv) {
        try {
          const created = await agentApi.createConversation(
            contextTitle(nextContext), nextContext, target, nextClientDir,
          )
          currentIdRef.current = created.id
          loadedIdRef.current = created.id
          setCurrentId(created.id)
          setCurrentConv(created)
          currentConvRef.current = created
          upsertConversation(created)
          seedCachedHistory(created)
          if (contextPathProp === undefined) {
            setContextPath(nextContext)
            syncHash(created.id, nextContext)
          }
          if (onOpenDirectory) onOpenDirectory(nextContext)
          message.success(t('已切换目录：{{path}}', { path: nextClientDir || nextContext }))
        } catch (reason) {
          message.error(t('切换目录失败：{{message}}', { message: errorText(reason) }))
        }
        return
      }
      if (busy) {
        message.info(t('当前回合仍在进行，请结束后再切换目录'))
        return
      }
      try {
        const updated = await agentApi.updateSettings(currentConv.id, {
          context_path: nextContext,
          client_dir: nextClientDir,
        })
        upsertConversation(updated)
        setCurrentConv((previous) => ({ ...(previous || updated), ...updated }))
        currentConvRef.current = updated
        if (contextPathProp === undefined) {
          setContextPath(nextContext)
          syncHash(updated.id, nextContext)
        }
        // 嵌入式聊天：同步文件管理器当前目录，保持「目录 + 机器」来源一致。
        if (onOpenDirectory) onOpenDirectory(nextContext)
        message.success(t('已切换目录：{{path}}', { path: nextClientDir || nextContext }))
      } catch (reason) {
        message.error(t('切换目录失败：{{message}}', { message: errorText(reason) }))
      }
    },
    [
      busy, contextPathProp, currentConv, displayTarget, message, onOpenDirectory,
      seedCachedHistory, syncHash, t, upsertConversation,
    ],
  )

  const hostPicker = useMemo<ChatHostPicker>(
    () => ({
      options: hostOptions,
      loading: hostPickerLoading,
      onOpen: openHostPicker,
      onRefresh: () => {
        void refreshHostPeers()
      },
      onSelect: (option) => {
        void switchHost(option)
      },
    }),
    [hostOptions, hostPickerLoading, openHostPicker, refreshHostPeers, switchHost],
  )

  // 新对话空状态展示的环境信息：主机 / 当前目录 / 工作空间 / 物理路径。
  const environmentItems = useMemo<ChatEnvironmentItem[]>(() => {
    const conversationPath = currentConv
      ? (currentConv.context_path || '')
      : (locationPath || contextPath || '')
    const conversationClientDir = currentConv
      ? (currentConv.client_dir || '')
      : (locationClientDir || '')
    const derivedLocalDir = displayTarget === 'local'
      ? deriveClientDir(conversationPath, 'local')
      : null
    const directoryValue = targetKind === 'client'
      ? (
          conversationClientDir
          || derivedLocalDir
          || (conversationPath === DEVICE_ROOT ? t('此电脑') : conversationPath)
          || t('未指定')
        )
      : (conversationPath || t('未指定'))
    const directoryCopyable = Boolean(
      targetKind === 'client'
        ? (conversationClientDir || derivedLocalDir || conversationPath)
        : conversationPath,
    )
    const hostPath = isSuperadmin && targetKind === 'server'
      ? (currentConv?.cwd || '')
      : ''
    const items: ChatEnvironmentItem[] = [
      {
        key: 'host',
        label: t('主机'),
        value: targetName,
        icon: targetKind === 'client' ? 'client' : 'server',
        tone: targetKind,
        pickHost: true,
      },
      {
        key: 'directory',
        label: t('当前目录'),
        value: directoryValue,
        icon: 'folder',
        copyable: directoryCopyable,
        onActivate: () => setDirectoryPickerOpen(true),
        activateTitle: t('点击选择目录'),
      },
    ]
    if (workspaceRoot && isSuperadmin && targetKind === 'server') {
      items.push({
        key: 'workspace',
        label: t('工作空间'),
        value: workspaceRoot,
        icon: 'workspace',
        copyable: true,
        onActivate: workspaceVirtualPath && canBrowseFiles
          ? () => browseDirectoryInFiles(workspaceVirtualPath)
          : undefined,
        activateTitle: workspaceVirtualPath
          ? t('在文件管理器中打开：{{path}}', { path: workspaceVirtualPath })
          : undefined,
      })
    } else if (!isSuperadmin && targetKind === 'server') {
      items.push({
        key: 'workspace',
        label: t('工作空间'),
        value: t('个人云盘'),
        icon: 'workspace',
      })
    }
    if (hostPath) {
      items.push({
        key: 'hostPath',
        label: t('物理路径'),
        value: hostPath,
        icon: 'host',
        copyable: true,
      })
    }
    return items
  }, [
    browseDirectoryInFiles, canBrowseFiles, contextPath, currentConv, displayTarget,
    isSuperadmin, locationClientDir, locationPath, t, targetKind, targetName, workspaceRoot,
    workspaceVirtualPath,
  ])

  const contextChipLabel = contextPath
    ? (
        targetKind === 'client' && displayTarget === 'local'
          ? (currentConv?.client_dir || deriveClientDir(contextPath, 'local') || contextPath)
          : contextPath
      )
    : ''

  const savePrompt = useCallback(
    async (text: string, reset = false) => {
      setPromptSaving(true)
      try {
        const result = await saveAgentPrompt(reset ? '' : text)
        setPromptIsCustom(result.is_custom)
        if (reset) {
          setPromptText(promptTemplate)
          message.success(t('已恢复内置模板'))
        } else {
          message.success(t('提示词已保存，新消息将使用新的提示词'))
        }
      } catch (reason) {
        message.error(t('保存失败：{{message}}', { message: errorText(reason) }))
      } finally {
        setPromptSaving(false)
      }
    },
    [message, promptTemplate, t],
  )

  const saveSettings = useCallback(async () => {
    if (!currentConv) return
    setSettingsSaving(true)
    try {
      if (settingsSection === 'permission') {
        // 权限页配置的是用户默认权限：新建对话和选择“默认”的对话都跟随它。
        const saved = await saveAgentPreferences({
          permission_mode: defaultPermission,
          file_write: defaultFileWrite,
        })
        setDefaultPermission(saved.permission_mode)
        setDefaultFileWrite(Boolean(saved.file_write))
        message.success(t('默认权限已保存'))
      } else {
        // 模型页配置的是用户默认模型/推理，对话里选“默认”时跟随。
        const saved = await saveAgentPreferences({
          model: defaultModel.trim() || null,
          effort: defaultEffort === 'default'
            ? null
            : (defaultEffort as AgentPreferences['effort']),
        })
        setDefaultModel(saved.model || '')
        setDefaultEffort(saved.effort || 'default')
        message.success(t('默认模型与推理已保存'))
      }
      setSettingsOpen(false)
    } catch (reason) {
      message.error(t('保存失败：{{message}}', { message: errorText(reason) }))
    } finally {
      setSettingsSaving(false)
    }
  }, [
    currentConv, defaultEffort, defaultFileWrite, defaultModel, defaultPermission,
    message, settingsSection, t,
  ])

  const rewindConversation = useCallback(
    (target?: Message) => {
      if (!currentConv) {
        message.info(t('先创建或选择一个对话'))
        return
      }
      if (busy) {
        message.info(t('当前回合仍在进行，结束后再回退'))
        return
      }
      if (backgroundTasks.some((task) => isBackgroundTaskActive(task))) {
        message.info(t('当前有后台任务运行中，结束后再回退'))
        return
      }
      modal.confirm({
        title: target ? t('回退到这一轮之前') : t('回退上一轮'),
        content: t(
          '会撤销这一轮及之后的对话，并恢复 AI 对文件的修改。命令、安装、服务等副作用不会撤销。',
        ),
        okText: t('回退'),
        okButtonProps: { danger: true },
        cancelText: t('取消'),
        onOk: async () => {
          try {
            const result = await agentApi.rewind(
              currentConv.id,
              target ? { message_id: target.id } : {},
            )
            setMessages(result.messages)
            seenRef.current = new Set(result.messages.map((item) => item.id))
            streamingRef.current = {}
            setStreaming({})
            setTools(result.tool_calls || [])
            const nextTasks = result.background_tasks || []
            setBackgroundTasks(nextTasks)
            taskStatusRef.current = Object.fromEntries(
              nextTasks.map((task) => [task.task_id, task.status]),
            )
            setPendingApprovals([])
            setResolvedApprovals(result.approvals || [])
            setCurrentConv(result.conversation)
            upsertConversation(result.conversation)
            setBusy(false)
            setStatus('idle')
            if (result.text) setDraft(result.text)
            message.success(t('已回退，修改后可以重新发送'))
          } catch (reason) {
            message.error(t('回退失败：{{message}}', { message: errorText(reason) }))
          }
        },
      })
    },
    [backgroundTasks, busy, currentConv, message, modal, setPendingApprovals, t, upsertConversation],
  )

  const compactConversation = useCallback(async () => {
    if (!currentConv) return
    setCompacting(true)
    try {
      await agentApi.compact(currentConv.id)
      message.success(t('已开始压缩上下文'))
    } catch (reason) {
      message.error(t('压缩失败：{{message}}', { message: errorText(reason) }))
    } finally {
      setCompacting(false)
    }
  }, [currentConv, message, t])

  const applyRuntimeSetting = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!currentConv) {
        message.info(t('先创建或选择一个对话'))
        return
      }
      try {
        const updated = await agentApi.updateSettings(currentConv.id, patch)
        setCurrentConv((previous) => ({ ...(previous || currentConv), ...updated }))
        upsertConversation(updated)
      } catch (reason) {
        message.error(t('保存设置失败：{{message}}', { message: errorText(reason) }))
        setSettingsModel(currentConv.model || '')
        setSettingsEffort(currentConv.effort || 'default')
        setSettingsMode(currentConv.permission_mode || 'default')
        setSettingsPlan(Boolean(currentConv.plan_mode))
      }
    },
    [currentConv, message, t, upsertConversation],
  )

  const openRename = useCallback((conversation: Conversation) => {
    setRenameTarget(conversation)
    setRenameValue(conversation.title || '')
  }, [])

  const saveRename = useCallback(async () => {
    if (!renameTarget) return
    const title = renameValue.trim()
    if (!title) return
    try {
      const updated = await agentApi.rename(renameTarget.id, title)
      upsertConversation(updated)
      if (currentIdRef.current === updated.id) setCurrentConv(updated)
      setRenameTarget(null)
    } catch (reason) {
      message.error(t('重命名失败：{{message}}', { message: errorText(reason) }))
    }
  }, [message, renameTarget, renameValue, t, upsertConversation])

  const deleteConversation = useCallback(
    async (conversation: Conversation) => {
      // 运行中的回合删除会丢失结果；服务端也会拒绝，这里提前提示。
      const state = activity[conversation.id]
      if (state?.running || conversation.running) {
        message.warning(t('对话正在运行，结束后才能删除'))
        return
      }
      if (Number(conversation.background_tasks_running || 0) > 0) {
        message.warning(t('会话有后台任务运行中，结束后才能删除'))
        return
      }
      try {
        await agentApi.remove(conversation.id)
        setConversations((previous) =>
          previous.filter((item) => item.id !== conversation.id),
        )
        if (currentIdRef.current === conversation.id) resetConversationState()
        message.success(t('对话已删除'))
      } catch (reason) {
        message.error(t('删除失败：{{message}}', { message: errorText(reason) }))
      }
    },
    [activity, message, resetConversationState, t],
  )

  const statusText = t(STATUS_TEXT[status] || status)
  const usage = contextUsage?.percentage
  const activeBackgroundCount = Math.max(
    backgroundTasks.filter((task) => isBackgroundTaskActive(task)).length,
    Number(currentConv?.background_tasks_running || 0),
  )

  const sidebarBrand = (
    <div className="dragon-chat-brand">
      <span className="dragon-chat-brand-mark"><Bot size={15} /></span>
      <div>
        <strong>Dragon AI</strong>
        <small>{t('文件与服务助手')}</small>
      </div>
      {isMobile && (
        <Button
          className="dragon-chat-sidebar-close"
          type="text"
          size="small"
          icon={<X size={16} />}
          onClick={() => setSidebarOpen(false)}
        />
      )}
    </div>
  )

  const multiWindowEnabled = canOpenMultiWindow()
  const openConversationWindow = (conversation: Conversation) => {
    void openChatInNewWindow({ conversationId: conversation.id }).then((result) => {
      if (!result.ok) message.error(result.error || t('打开新窗口失败'))
    })
  }
  const openNewConversationWindow = () => {
    void openChatInNewWindow({ newConversation: true }).then((result) => {
      if (!result.ok) message.error(result.error || t('打开新窗口失败'))
    })
  }

  const sidebarContent = (
    <>
      <ConversationList
        conversations={conversations}
        currentId={currentId}
        activity={activity}
        onSelect={(conversation) => void selectConversation(conversation)}
        onCreate={() => void createConversation()}
        onRename={openRename}
        onDelete={deleteConversation}
        onPopout={multiWindowEnabled ? openConversationWindow : undefined}
        onCreateWindow={multiWindowEnabled ? openNewConversationWindow : undefined}
      />
      <div className="dragon-chat-sidebar-footer">
        <div className="dragon-chat-sidebar-user">
          <span title={username || ''}>{username || t('未登录')}</span>
          <div className="dragon-chat-sidebar-actions">
            <Tooltip title={t('消息')}>
              <Badge count={inboxUnread} size="small" overflowCount={99}>
                <Button
                  type="text"
                  size="small"
                  aria-label={t('消息')}
                  icon={<Bell size={15} />}
                  onClick={() => {
                    setSidebarOpen(false)
                    if (manageHash) {
                      window.location.assign('/inbox/')
                    } else {
                      openInboxThread()
                    }
                  }}
                />
              </Badge>
            </Tooltip>
            <Tooltip title={t('对话设置')}>
              <Button
                type="text"
                size="small"
                aria-label={t('对话设置')}
                icon={<Settings size={15} />}
                onClick={() => openSettings()}
              />
            </Tooltip>
            <Tooltip title={theme === 'dark' ? t('切换到浅色') : t('切换到深色')}>
              <Button
                type="text"
                size="small"
                icon={theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
                onClick={toggleTheme}
              />
            </Tooltip>
            <Tooltip title={t('退出登录')}>
              <Button
                type="text"
                size="small"
                icon={<LogOut size={15} />}
                onClick={() => {
                  useMusicStore.getState().stop()
                  logout()
                }}
              />
            </Tooltip>
          </div>
        </div>
      </div>
    </>
  )

  const modelOptions = [
    { value: 'default', label: t('默认模型') },
    { value: 'haiku', label: 'Haiku' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'opus', label: 'Opus' },
  ]
  if (settingsModel && !modelOptions.some((item) => item.value === settingsModel)) {
    modelOptions.push({ value: settingsModel, label: settingsModel })
  }

  const togglePlanMode = useCallback(() => {
    if (!currentConv) return
    const next = !settingsPlan
    setSettingsPlan(next)
    void applyRuntimeSetting({ plan_mode: next ? 1 : 0 })
  }, [applyRuntimeSetting, currentConv, settingsPlan])

  const showCommandHelp = useCallback(() => {
    const text = [
      t('可用命令：'),
      `/compact  ${t('压缩当前上下文')}`,
      `/plan  ${t('切换计划模式')}`,
      `/model  ${t('打开模型与推理设置')}`,
      `/rewind  ${t('回退到上一轮之前')}`,
      `/new  ${t('新建对话')}`,
      `/help  ${t('查看命令')}`,
    ].join('\n')
    setMessages((previous) => [
      ...previous,
      {
        id: -Date.now(),
        conversation_id: currentIdRef.current || '',
        seq: -1,
        role: 'system',
        kind: 'notice',
        content: { text },
        created_at: Date.now(),
      } as Message,
    ])
  }, [t])

  const searchFiles = useCallback(async (query: string) => {
    if (!currentConv || !agentInfo?.is_superadmin) return []
    try {
      return await agentApi.searchFiles(currentConv.id, query)
    } catch {
      return []
    }
  }, [agentInfo?.is_superadmin, currentConv])

  const slashCommands = useMemo(() => [
    {
      id: 'help',
      label: '/help',
      description: t('查看可用命令'),
      run: showCommandHelp,
    },
    {
      id: 'compact',
      label: '/compact',
      description: t('压缩当前上下文'),
      run: () => void compactConversation(),
    },
    {
      id: 'plan',
      label: '/plan',
      description: settingsPlan ? t('关闭计划模式') : t('开启计划模式'),
      run: togglePlanMode,
    },
    {
      id: 'model',
      label: '/model',
      description: t('模型、推理深度与权限'),
      run: () => openSettings('runtime'),
    },
    {
      id: 'rewind',
      label: '/rewind',
      description: t('回退到上一轮之前'),
      run: () => rewindConversation(),
    },
    {
      id: 'new',
      label: '/new',
      description: t('新建对话'),
      run: () => void createConversation(),
    },
  ], [
    compactConversation, createConversation, openSettings, rewindConversation,
    settingsPlan, showCommandHelp, t, togglePlanMode,
  ])

  const effectiveMode = settingsMode === 'default' ? defaultPermission : settingsMode
  const runtimeSettings = (
    <div className="dragon-chat-runtime-controls">
      <label className="dragon-chat-runtime-control">
        <span>{t('模型')}</span>
        <Select
          size="small"
          variant="borderless"
          value={settingsModel || 'default'}
          options={modelOptions}
          disabled={!currentConv}
          popupMatchSelectWidth={false}
          onChange={(value) => {
            const model = value === 'default' ? '' : value
            setSettingsModel(model)
            void applyRuntimeSetting({ model })
          }}
        />
      </label>
      <label className="dragon-chat-runtime-control">
        <span>{t('推理')}</span>
        <Select
          size="small"
          variant="borderless"
          value={settingsEffort || 'default'}
          disabled={!currentConv}
          popupMatchSelectWidth={false}
          options={[
            { value: 'default', label: t('默认') },
            { value: 'low', label: t('低') },
            { value: 'medium', label: t('中') },
            { value: 'high', label: t('高') },
            { value: 'xhigh', label: t('极高') },
            { value: 'max', label: t('最大') },
          ]}
          onChange={(value) => {
            setSettingsEffort(value)
            void applyRuntimeSetting({
              effort: value === 'default' ? null : value,
            })
          }}
        />
      </label>
      <label
        className={`dragon-chat-runtime-control${
          effectiveMode === 'bypass' ? ' danger' : ''
        }`}
      >
        <span>{t('权限')}</span>
        <Select
          size="small"
          variant="borderless"
          value={settingsMode}
          disabled={!currentConv}
          popupMatchSelectWidth={false}
          options={[
            { value: 'default', label: t('默认') },
            { value: 'standard', label: t('标准') },
            { value: 'auto', label: t('自动') },
            { value: 'bypass', label: 'Bypass' },
          ]}
          onChange={(value) => {
            setSettingsMode(value)
            void applyRuntimeSetting({
              permission_mode: value === 'default' ? null : value,
            })
          }}
        />
      </label>
      <Tooltip title={t('计划模式（Shift+Tab）')}>
        <Button
          type={settingsPlan ? 'primary' : 'text'}
          size="small"
          className="dragon-chat-plan-toggle"
          icon={<ClipboardList size={15} />}
          disabled={!currentConv}
          onClick={togglePlanMode}
        >
          {t('计划')}
        </Button>
      </Tooltip>
      <Tooltip title={t('更多对话设置')}>
        <Button
          type="text"
          size="small"
          aria-label={t('更多对话设置')}
          icon={<SlidersHorizontal size={15} />}
          disabled={!currentConv}
          onClick={() => openSettings()}
        />
      </Tooltip>
    </div>
  )

  const settingsNavItems = [
    {
      key: 'directory' as const,
      label: t('当前目录'),
      description: t('当前对话的工作目录'),
      icon: Folder,
    },
    {
      key: 'runtime' as const,
      label: t('默认模型与推理'),
      description: t('新建对话的模型、推理深度'),
      icon: Cpu,
    },
    {
      key: 'permission' as const,
      label: t('默认权限'),
      description: t('新建对话的确认方式'),
      icon: ShieldCheck,
    },
    {
      key: 'display' as const,
      label: t('显示'),
      description: t('思考过程折叠'),
      icon: ListCollapse,
    },
    {
      key: 'notify' as const,
      label: t('提醒'),
      description: t('完成与提问提示音'),
      icon: Bell,
    },
    {
      key: 'prompt' as const,
      label: t('系统提示词'),
      description: t('自定义 AI 行为'),
      icon: ScrollText,
    },
  ]

  const changeTurnSound = useCallback((value: boolean) => {
    setTurnSound(value)
    writeTurnSound(value)
    if (!value) return
    // 开启时顺手试听当前音色，也顺便解锁 AudioContext。
    unlockTurnSound()
    playTurnSound(turnSoundPreset)
  }, [turnSoundPreset])

  const chooseTurnSound = useCallback((preset: TurnSoundPreset) => {
    setTurnSoundPreset(preset)
    writeTurnSoundPreset(preset)
    unlockTurnSound()
    playTurnSound(preset)
  }, [])

  const changeTurnSoundVolume = useCallback((value: number) => {
    setTurnSoundVolume(value)
    writeTurnSoundVolume(value)
  }, [])

  const previewTurnSound = useCallback((value: number) => {
    unlockTurnSound()
    playTurnSound(turnSoundPreset, value)
  }, [turnSoundPreset])

  const testTurnSound = useCallback(() => {
    unlockTurnSound()
    playTurnSound(turnSoundPreset, turnSoundVolume)
  }, [turnSoundPreset, turnSoundVolume])

  const changeFoldThinking = useCallback((value: boolean) => {
    setFoldThinking(value)
    writeFoldThinking(value)
  }, [])

  const permissionOptions: {
    value: AgentPreferences['permission_mode']
    label: string
    description: string
  }[] = [
    {
      value: 'standard',
      label: t('标准'),
      description: t('危险操作需要你在对话中确认。'),
    },
    {
      value: 'auto',
      label: t('自动'),
      description: t('低、中风险操作自动执行，高风险仍需确认。'),
    },
    {
      value: 'bypass',
      label: 'Bypass',
      description: t('跳过大部分确认，仅在你完全信任当前任务时使用。'),
    },
  ]

  const usagePercent = Math.max(0, Math.min(100, Number(usage) || 0))

  const confirmCompactConversation = useCallback(() => {
    if (!currentConv) {
      message.info(t('先创建或选择一个对话'))
      return
    }
    if (!currentConv.cli_session_id) {
      message.info(t('发送过至少一条消息后即可压缩'))
      return
    }
    if (busy) {
      message.info(t('当前回合仍在进行，结束后再压缩'))
      return
    }
    modal.confirm({
      title: t('压缩当前会话？'),
      content: t(
        '当前上下文已使用 {{percent}}%。压缩会把较早的对话总结成摘要以减少 token 占用，聊天记录仍会保留。',
        { percent: usagePercent },
      ),
      okText: t('开始压缩'),
      cancelText: t('取消'),
      onOk: () => compactConversation(),
    })
  }, [busy, compactConversation, currentConv, message, modal, t, usagePercent])

  // 上下文用量：40% 起橙色，60% 起红色；点击可直接压缩。
  // 显示为圆环 + 中间整数百分比，节省标题栏横向空间。
  const contextLevel = usagePercent >= 60 ? 'danger' : usagePercent >= 40 ? 'warn' : 'normal'
  const usageKnown = typeof usage === 'number'
  const contextPercentLabel = usageKnown ? String(Math.round(usagePercent)) : '—'
  const CONTEXT_RING_RADIUS = 14.5
  const contextRingCircumference = 2 * Math.PI * CONTEXT_RING_RADIUS
  const contextMeter = (
    <Tooltip
      title={usageKnown
        ? t('上下文 {{used}} / {{total}} · 点击压缩', {
          used: contextUsage?.total_tokens || 0,
          total: contextUsage?.max_tokens || 0,
        })
        : t('上下文用量统计中 · 点击压缩')}
    >
      <button
        type="button"
        className={`dragon-context-meter ${contextLevel}${usageKnown ? '' : ' unknown'}`}
        disabled={compacting}
        aria-label={usageKnown
          ? t('上下文已用 {{percent}}%，点击压缩', { percent: Math.round(usagePercent) })
          : t('上下文用量统计中')}
        onClick={confirmCompactConversation}
      >
        <span className="dragon-context-meter-ring" aria-hidden="true">
          <svg viewBox="0 0 36 36" width="36" height="36">
            <circle
              className="dragon-context-meter-ring-track"
              cx="18"
              cy="18"
              r={CONTEXT_RING_RADIUS}
            />
            <circle
              className="dragon-context-meter-ring-fill"
              cx="18"
              cy="18"
              r={CONTEXT_RING_RADIUS}
              transform="rotate(-90 18 18)"
              strokeDasharray={contextRingCircumference}
              strokeDashoffset={
                usageKnown
                  ? contextRingCircumference * (1 - usagePercent / 100)
                  : contextRingCircumference
              }
            />
          </svg>
        </span>
        <span className="dragon-context-meter-text">{contextPercentLabel}</span>
      </button>
    </Tooltip>
  )

  const todos = useMemo<TodoItem[]>(() => {
    for (let index = tools.length - 1; index >= 0; index -= 1) {
      const tool = tools[index]
      if (tool.tool_name !== 'TodoWrite') continue
      const raw = (tool.input as Record<string, unknown> | undefined)?.todos
      if (!Array.isArray(raw)) continue
      return raw.filter(
        (item): item is TodoItem => Boolean(item) && typeof item === 'object',
      )
    }
    return []
  }, [tools])

  const settingsPanel = (() => {
    if (settingsSection === 'directory') {
      const conversationPath = currentConv?.context_path || contextPath || ''
      const clientDir = currentConv?.client_dir
        || (targetKind === 'client' && displayTarget === 'local'
          ? deriveClientDir(conversationPath, 'local') || ''
          : '')
      const hostPath = agentInfo?.is_superadmin ? currentConv?.cwd || '' : ''
      return (
        <section className="dragon-settings-panel">
          <header className="dragon-settings-panel-head">
            <h3>{t('当前目录')}</h3>
            <p>
              {t(
                '当前对话绑定的目录，AI 会把相对路径解析到这里；在文件管理器中切换目录时会自动切换到对应目录的对话。',
              )}
            </p>
          </header>
          {targetKind === 'client' && (
            <div className="dragon-settings-dir-card">
              <span className="dragon-settings-dir-label">
                {t('客户端目录（目标电脑上的真实路径）')}
              </span>
              <div className="dragon-settings-dir-row">
                <code>{clientDir || t('未指定')}</code>
                {clientDir && (
                  <Button
                    size="small"
                    type="text"
                    icon={<Copy size={14} />}
                    aria-label={t('复制路径')}
                    onClick={() => void copyDirectory(clientDir)}
                  >
                    {t('复制')}
                  </Button>
                )}
              </div>
              <small>
                {t('AI 发送消息时会收到「当前客户端目录：…」提示，客户端工具默认以该目录为工作目录。')}
              </small>
            </div>
          )}
          <div className="dragon-settings-dir-card">
            <span className="dragon-settings-dir-label">
              {targetKind === 'client'
                ? t('当前目录（设备视图路径）')
                : t('当前目录（WebDAV 虚拟路径）')}
            </span>
            <div className="dragon-settings-dir-row">
              <code>{conversationPath || t('未指定')}</code>
              {conversationPath && (
                <Button
                  size="small"
                  type="text"
                  icon={<Copy size={14} />}
                  aria-label={t('复制路径')}
                  onClick={() => void copyDirectory(conversationPath)}
                >
                  {t('复制')}
                </Button>
              )}
            </div>
            <small>
              {targetKind === 'client'
                ? t('AI 在目标客户端上执行时使用的目录绑定；在文件管理器中切换目录会自动切换到对应对话。')
                : t('AI 发送消息时会收到「当前目录：…」提示，相对路径都以该目录为基准。')}
            </small>
          </div>
          {agentInfo?.is_superadmin && (
            <div className="dragon-settings-dir-card">
              <span className="dragon-settings-dir-label">{t('服务器本机路径')}</span>
              <div className="dragon-settings-dir-row">
                <code>{hostPath || t('未指定')}</code>
                {hostPath && (
                  <Button
                    size="small"
                    type="text"
                    icon={<Copy size={14} />}
                    aria-label={t('复制路径')}
                    onClick={() => void copyDirectory(hostPath)}
                  >
                    {t('复制')}
                  </Button>
                )}
              </div>
              <small>{t('AI 的命令与文件工具实际在该本机路径下执行。')}</small>
            </div>
          )}
        </section>
      )
    }

    if (settingsSection === 'permission') {
      return (
        <section className="dragon-settings-panel">
          <header className="dragon-settings-panel-head">
            <h3>{t('默认权限')}</h3>
            <p>
              {t(
                '新建对话默认使用的权限模式；输入框上方把权限设为「默认」的对话也会跟随这里。修改后点击右上角保存生效。',
              )}
            </p>
          </header>
          <div
            className="dragon-settings-options"
            role="radiogroup"
            aria-label={t('默认权限')}
          >
            {permissionOptions.map((option) => {
              const active = defaultPermission === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`dragon-settings-option${
                    active ? ' active' : ''
                  }${option.value === 'bypass' ? ' warning' : ''}`}
                  onClick={() => setDefaultPermission(option.value)}
                >
                  <strong>{option.label}</strong>
                  <span>{option.description}</span>
                </button>
              )
            })}
          </div>
          {defaultPermission === 'bypass' && (
            <Alert
              type="warning"
              showIcon
              message={t('Bypass 模式会跳过大部分确认，仅建议在你完全信任当前任务时使用。')}
            />
          )}
          {!agentInfo?.is_superadmin && (
            <>
              <div className="dragon-settings-switch-row" style={{ marginTop: 20 }}>
                <div className="dragon-settings-switch-text">
                  <strong>{t('允许 AI 修改我的 WebDAV 文件')}</strong>
                  <small>
                    {t(
                      '开启后 AI 可以修改你 WebDAV 主目录内的静态页面和轻服务代码（/service/main.js），并可调用接口、查看日志、模拟房间测试；虚拟目录始终只读。',
                    )}
                  </small>
                </div>
                <Switch
                  checked={defaultFileWrite}
                  onChange={setDefaultFileWrite}
                />
              </div>
              <div className="dragon-settings-hint">
                {t(
                  '写操作仅限你的 WebDAV 主目录，单次写入上限 2MB，并会记录审计日志。保存后从下一条消息生效。',
                )}
              </div>
            </>
          )}
        </section>
      )
    }

    if (settingsSection === 'display') {
      return (
        <section className="dragon-settings-panel">
          <header className="dragon-settings-panel-head">
            <h3>{t('显示')}</h3>
            <p>{t('控制对话内容的展示方式。设置只保存在当前设备，随时可以修改。')}</p>
          </header>
          <div className="dragon-settings-switch-row">
            <div className="dragon-settings-switch-text">
              <strong>{t('思考过程默认折叠')}</strong>
              <small>{t('开启后思考过程保持折叠，点击「思考过程」即可展开查看。')}</small>
            </div>
            <Switch checked={foldThinking} onChange={changeFoldThinking} />
          </div>
          <div className="dragon-settings-hint">
            {t('关闭后，正在输出的思考过程会自动展开；历史记录始终默认折叠。')}
          </div>
        </section>
      )
    }

    if (settingsSection === 'notify') {
      const supported = turnSoundSupported()
      const notificationStream = turnSoundUsesNotificationStream()
      return (
        <section className="dragon-settings-panel">
          <header className="dragon-settings-panel-head">
            <h3>{t('提醒')}</h3>
            <p>
              {t(
                'AI 回合结束或向你提问时播放提示音，切到别的页面或窗口时也能留意进度。设置只保存在当前设备，随时可以关掉。',
              )}
            </p>
          </header>
          <div className="dragon-settings-switch-row">
            <div className="dragon-settings-switch-text">
              <strong>{t('完成与提问提示音')}</strong>
              <small>{t('任意对话的回合结束或需要你回答时播放；手动停止的回合不响。')}</small>
            </div>
            <Switch checked={turnSound} onChange={changeTurnSound} disabled={!supported} />
          </div>
          <div className="dragon-sound-volume">
            <div className="dragon-sound-volume-head">
              <strong>{t('提示音音量')}</strong>
              <span className="dragon-sound-volume-value">{turnSoundVolume}%</span>
            </div>
            <div className="dragon-sound-volume-row">
              <Slider
                className="dragon-sound-volume-slider"
                min={0}
                max={100}
                step={5}
                value={turnSoundVolume}
                disabled={!supported}
                tooltip={{ formatter: (value) => `${value}%` }}
                onChange={changeTurnSoundVolume}
                onChangeComplete={previewTurnSound}
              />
              <Button
                size="small"
                icon={<Play size={13} />}
                disabled={!supported}
                onClick={testTurnSound}
              >
                {t('播放测试')}
              </Button>
            </div>
            <small className="dragon-sound-volume-hint">
              {notificationStream
                ? t('拖动滑杆松手或点击「播放测试」即可试听当前音色和音量；如果仍听不到，请检查系统通知音量或勿扰模式。')
                : t('拖动滑杆松手或点击「播放测试」即可试听当前音色和音量；如果仍听不到，请检查系统媒体音量。')}
            </small>
          </div>
          <div
            className="dragon-settings-options"
            role="radiogroup"
            aria-label={t('提示音音色')}
          >
            {TURN_SOUND_OPTIONS.map((option) => {
              const active = turnSoundPreset === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`dragon-settings-option${active ? ' active' : ''}`}
                  disabled={!supported}
                  onClick={() => chooseTurnSound(option.value)}
                >
                  <strong>{t(option.label)}</strong>
                  <span>{t(option.description)}</span>
                </button>
              )
            })}
          </div>
          <div className="dragon-settings-hint">
            {notificationStream
              ? t('提示音通过系统通知音频流播放，受系统通知音量控制；点击音色即可试听。')
              : t('点击音色即可试听；实际音量还会受设备媒体音量影响。')}
          </div>
          {!supported && (
            <Alert
              type="warning"
              showIcon
              message={t('当前环境不支持 Web Audio，无法播放提示音。')}
            />
          )}
        </section>
      )
    }

    if (settingsSection === 'prompt') {
      return (
        <section className="dragon-settings-panel">
          <header className="dragon-settings-panel-head">
            <h3>{t('系统提示词')}</h3>
            <p>{t('决定 AI 的角色、规则和文件访问方式，对之后发送的消息生效。')}</p>
          </header>
          <div className="dragon-chat-prompt-editor">
            <div className="dragon-chat-prompt-head">
              <span>
                {promptIsCustom ? t('当前使用自定义提示词') : t('当前使用内置模板')}
              </span>
              <small>
                {promptIsCustom ? t('已写入你的账号目录') : t('保存后会复制为你的自定义文件')}
              </small>
            </div>
            <Alert
              type="info"
              showIcon
              message={
                promptIsCustom
                  ? t('修改后点击「保存提示词」写入你的账号目录，对之后的消息生效。')
                  : t(
                    '编辑后点击「保存提示词」会把模板复制成你的自定义文件，之后可以完全自由修改。',
                  )
              }
            />
            <Input.TextArea
              value={promptText}
              onChange={(event) => setPromptText(event.target.value)}
              autoSize={{ minRows: isMobile ? 10 : 14, maxRows: isMobile ? 18 : 26 }}
              maxLength={20000}
              showCount
              disabled={promptLoading}
              placeholder={t('加载中…')}
            />
            <div className="dragon-chat-prompt-vars">
              {t('运行时变量：')}
              {'{{project_root}}'}、{'{{workspace_root}}'}、{'{{services}}'}、
              {'{{virtual_labels}}'}、{'{{context_block}}'}
            </div>
            <Space size="small" wrap>
              <Button
                size="small"
                type="primary"
                loading={promptSaving}
                disabled={promptLoading}
                onClick={() => void savePrompt(promptText)}
              >
                {t('保存提示词')}
              </Button>
              <Button
                size="small"
                disabled={promptLoading}
                onClick={() => setPromptText(promptTemplate)}
              >
                {t('载入模板')}
              </Button>
              <Button
                size="small"
                disabled={promptLoading || !promptIsCustom}
                onClick={() => void savePrompt('', true)}
              >
                {t('恢复默认模板')}
              </Button>
            </Space>
          </div>
        </section>
      )
    }

    return (
      <section className="dragon-settings-panel">
        <header className="dragon-settings-panel-head">
          <h3>{t('默认模型与推理')}</h3>
          <p>
            {t(
              '新建对话默认使用的模型和推理深度；输入框上方把模型/推理设为「默认」的对话也会跟随这里。修改后点击右上角保存，新设置在下一条消息生效。',
            )}
          </p>
        </header>
        <label className="dragon-settings-field">
          <span>{t('模型')}</span>
          <Input
            value={defaultModel}
            placeholder={t('留空使用服务端全局默认模型')}
            onChange={(event) => setDefaultModel(event.target.value)}
          />
          <small>{t('可以填模型 ID，也可以留空跟随 config/agent.py 里的全局设置。')}</small>
        </label>
        <label className="dragon-settings-field">
          <span>{t('推理深度')}</span>
          <Select
            value={defaultEffort}
            onChange={setDefaultEffort}
            options={[
              { value: 'default', label: t('默认') },
              { value: 'low', label: 'low' },
              { value: 'medium', label: 'medium' },
              { value: 'high', label: 'high' },
              { value: 'xhigh', label: 'xhigh' },
              { value: 'max', label: 'max' },
            ]}
          />
          <small>{t('推理越深通常越慢，也更耗费 token。')}</small>
        </label>
      </section>
    )
  })()

  const settingsNav = (
    <nav
      className={`dragon-settings-nav${isMobile ? ' mobile' : ''}`}
      aria-label={t('设置分区')}
    >
      {settingsNavItems.map((item) => {
        const Icon = item.icon
        const active = settingsSection === item.key
        return (
          <button
            key={item.key}
            type="button"
            className={`dragon-settings-nav-item${active ? ' active' : ''}`}
            aria-current={active ? 'page' : undefined}
            title={item.description}
            onClick={() => setSettingsSection(item.key)}
          >
            <Icon size={16} />
            <span className="dragon-settings-nav-text">
              <span>{item.label}</span>
              {!isMobile && <small>{item.description}</small>}
            </span>
          </button>
        )
      })}
    </nav>
  )

  return (
    <div
      ref={chatRootRef}
      className={`dragon-chat${hideHeader ? ' dragon-chat-in-view' : ''}${embed ? ' embed' : ''}`}
    >
      {!hideHeader && (
      <header className="dragon-chat-header">
        <div className="dragon-chat-header-left">
          {isMobile && (
            <Button type="text" icon={<Menu size={18} />} onClick={() => setSidebarOpen(true)} />
          )}
          <div className="dragon-chat-title">
            <ChatTitleButton
              title={currentConv?.title || t('AI 对话')}
              hint={t('点击归位到当前对话目录')}
              onClick={returnToConversationDirectory}
            />
            <span className={`dragon-chat-conn ${socket.connected ? 'online' : 'offline'}`}>
              {socket.connected ? <Wifi size={13} /> : <WifiOff size={13} />}
              {socket.connected ? statusText : t('离线')}
            </span>
            {activeBackgroundCount > 0 && (
              <span className="dragon-chat-bg-chip" title={t('后台任务运行中')}>
                <Clock size={12} />
                {t('后台任务 {{count}}', { count: activeBackgroundCount })}
              </span>
            )}
            <span
              className={`dragon-chat-path-chip target-${targetKind}`}
              title={targetLabel}
            >
              {targetKind === 'client' ? <Monitor size={12} /> : <Server size={12} />}
              <span>{targetName}</span>
            </span>
            {contextChipLabel && (
              <span className="dragon-chat-path-chip" title={contextChipLabel}>
                <Folder size={12} />
                <span>{contextChipLabel}</span>
                <button
                  type="button"
                  aria-label={t('清除上下文')}
                  onClick={() => setContextPath(null)}
                >
                  <X size={11} />
                </button>
              </span>
            )}
          </div>
        </div>
        <div className="dragon-chat-header-right">
          {contextMeter}
          {agentInfo?.is_superadmin && <Tag color="gold">SuperAdmin</Tag>}
          {messages.some((item) => item.role === 'user') && (
            <Tooltip title={t('回退上一轮（撤销对话和文件改动）')}>
              <Button
                type="text"
                icon={<Undo2 size={18} />}
                aria-label={t('回退上一轮')}
                disabled={busy}
                onClick={() => rewindConversation()}
              />
            </Tooltip>
          )}
          <Tooltip title={t('新对话')}>
            <Button
              type="text"
              icon={<MessageSquarePlus size={18} />}
              aria-label={t('新对话')}
              onClick={() => void createConversation()}
            />
          </Tooltip>
          {embed && (
            <Tooltip title={t('对话设置')}>
              <Button type="text" icon={<Settings size={18} />} onClick={() => openSettings()} />
            </Tooltip>
          )}
        </div>
      </header>
      )}

      <div className="dragon-chat-body">
        {isMobile ? (
          <Drawer
            placement="left"
            width={300}
            open={sidebarOpen}
            closable={false}
            onClose={() => setSidebarOpen(false)}
            styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}
          >
            <div className="dragon-chat-sidebar dragon-chat-sidebar-mobile">
              {sidebarBrand}
              {sidebarContent}
            </div>
          </Drawer>
        ) : (
          !embed && (
            <aside className="dragon-chat-sidebar">
              {sidebarBrand}
              {sidebarContent}
            </aside>
          )
        )}

        <main className="dragon-chat-main">
          {hideHeader && (
            <div className="dragon-chat-subheader">
              {isMobile && (
                <Button
                  type="text"
                  icon={<Menu size={18} />}
                  onClick={() => setSidebarOpen(true)}
                />
              )}
              <div className="dragon-chat-subheader-title">
                <ChatTitleButton
                  title={currentConv?.title || t('AI 对话')}
                  hint={t('点击归位到当前对话目录')}
                  onClick={returnToConversationDirectory}
                />
                <span className={`dragon-chat-conn ${socket.connected ? 'online' : 'offline'}`}>
                  {socket.connected ? <Wifi size={13} /> : <WifiOff size={13} />}
                  {socket.connected ? statusText : t('离线')}
                </span>
                {activeBackgroundCount > 0 && (
                  <span className="dragon-chat-bg-chip" title={t('后台任务运行中')}>
                    <Clock size={12} />
                    {t('后台任务 {{count}}', { count: activeBackgroundCount })}
                  </span>
                )}
              </div>
              <div className="dragon-chat-subheader-actions">
                {contextMeter}
                {agentInfo?.is_superadmin && <Tag color="gold">SuperAdmin</Tag>}
                {messages.some((item) => item.role === 'user') && (
                  <Tooltip title={t('回退上一轮（撤销对话和文件改动）')}>
                    <Button
                      type="text"
                      icon={<Undo2 size={18} />}
                      aria-label={t('回退上一轮')}
                      disabled={busy}
                      onClick={() => rewindConversation()}
                    />
                  </Tooltip>
                )}
                <Tooltip title={t('新对话')}>
                  <Button
                    type="text"
                    icon={<MessageSquarePlus size={18} />}
                    aria-label={t('新对话')}
                    onClick={() => void createConversation()}
                  />
                </Tooltip>
              </div>
            </div>
          )}

          {error && (
          <Alert
            className="dragon-chat-error"
            type="error"
            showIcon
            closable
            message={error}
            onClose={() => setError(null)}
          />
        )}

        <MessageThread
          messages={messages}
          streaming={streaming}
          tools={tools}
          backgroundTasks={backgroundTasks}
          approvals={approvals}
          resolvedApprovals={resolvedApprovals}
          onDecide={decideApproval}
          onSuggestion={(text) => setDraft(text)}
          onRewind={rewindConversation}
          onStopBackgroundTask={stopBackgroundTask}
          busy={busy}
          autoScroll={autoScroll}
          onScrollState={setAutoScroll}
          active={active}
          usage={turnUsage}
          foldThinking={foldThinking}
          onInstallApk={installApkFromChat}
          loading={historyLoading}
          conversationId={currentId}
          searchTerm={searchTerm}
          searchApiRef={searchApiRef}
          onSearchInfo={onSearchInfo}
          targetKind={targetKind}
          targetLabel={targetLabel}
          environment={environmentItems}
          onCopyText={copyEnvironmentValue}
          hostPicker={hostPicker}
        />

        {todos.length > 0 && <TodoPanel todos={todos} />}

        <Composer
          value={draft}
          onChange={setDraft}
          onSend={() => void sendMessage()}
          onStop={stopTurn}
          busy={busy || sending}
          attachments={attachments}
          onUpload={uploadFiles}
          onRemoveAttachment={(index) =>
            setAttachments((previous) => previous.filter((_, itemIndex) => itemIndex !== index))
          }
          connected={socket.connected}
          settingsBar={runtimeSettings}
          planMode={settingsPlan}
          onTogglePlanMode={togglePlanMode}
          commands={slashCommands}
          onSearchFiles={searchFiles}
        />
        </main>
      </div>

      <ChatDirectoryPicker
        open={directoryPickerOpen}
        target={displayTarget}
        hostName={targetName}
        initialPath={currentConv?.context_path || locationPath || contextPath || ''}
        onCancel={() => setDirectoryPickerOpen(false)}
        onSelect={applyDirectoryChoice}
      />

      <Modal
        open={settingsOpen}
        onCancel={() => setSettingsOpen(false)}
        footer={null}
        closable={false}
        width="100vw"
        className="dragon-settings-modal"
        style={{ top: 0, maxWidth: '100vw', margin: 0, padding: 0 }}
        styles={{
          container: {
            padding: 0,
            height: '100dvh',
            borderRadius: 0,
            overflow: 'hidden',
            background: 'var(--dragon-bg)',
          },
          body: { padding: 0, height: '100dvh', overflow: 'hidden' },
        }}
      >
        <div className="dragon-settings-page">
          <header className="dragon-settings-header">
            <div className="dragon-settings-heading">
              <strong>{t('对话设置')}</strong>
              <small>{currentConv?.title || t('AI 对话')}</small>
            </div>
            <div className="dragon-settings-header-actions">
              {!isMobile && (
                <Button onClick={() => setSettingsOpen(false)}>{t('取消')}</Button>
              )}
              {settingsSection === 'prompt' ? (
                <Button
                  type="primary"
                  loading={promptSaving}
                  disabled={promptLoading}
                  onClick={() => void savePrompt(promptText)}
                >
                  {t('保存提示词')}
                </Button>
              ) : settingsSection === 'notify' ||
                settingsSection === 'display' ||
                settingsSection === 'directory' ? null : (
                <Button
                  type="primary"
                  loading={settingsSaving}
                  onClick={() => void saveSettings()}
                >
                  {t('保存')}
                </Button>
              )}
              <Button
                type="text"
                aria-label={t('关闭设置')}
                icon={<X size={18} />}
                onClick={() => setSettingsOpen(false)}
              />
            </div>
          </header>
          <div className="dragon-settings-body">
            {settingsNav}
            <div className="dragon-settings-content">{settingsPanel}</div>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(chatApkTask)}
        title={t('下载安装包')}
        footer={null}
        closable={false}
        maskClosable={false}
        keyboard={false}
      >
        <div className="dragon-transfer-body">
          <div className="dragon-transfer-name" title={chatApkTask?.name}>
            {chatApkTask?.name}
          </div>
          <Progress percent={chatApkTask?.percent ?? 0} status="active" />
          <div className="dragon-transfer-name">{t('下载完成后会自动打开系统安装器')}</div>
        </div>
      </Modal>

      <Modal
        title={t('重命名对话')}
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void saveRename()}
        okText={t('保存')}
        cancelText={t('取消')}
      >
        <Input
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onPressEnter={() => void saveRename()}
          maxLength={100}
        />
      </Modal>

      {isMobile && !sidebarOpen && !embed && (
        <button
          type="button"
          className={`dragon-sidebar-handle${inboxUnread > 0 ? ' has-unread' : ''}`}
          aria-label={inboxUnread > 0 ? t('打开侧边栏（{{count}} 条新消息）', { count: inboxUnread }) : t('打开侧边栏')}
          title={inboxUnread > 0 ? t('{{count}} 条新消息', { count: inboxUnread }) : t('打开侧边栏（也可从屏幕左边缘向右滑动）')}
          onClick={() => setSidebarOpen(true)}
        >
          <PanelLeftOpen size={18} aria-hidden />
          {inboxUnread > 0 && (
            <span className="dragon-sidebar-handle-dot">
              {inboxUnread > 99 ? '99+' : inboxUnread}
            </span>
          )}
        </button>
      )}
    </div>
  )
}
