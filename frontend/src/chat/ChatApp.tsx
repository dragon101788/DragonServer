import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, App as AntdApp, Button, Drawer, Input, InputNumber, Modal, Select, Tag, Tooltip,
} from 'antd'
import {
  Bot, FolderOpen, LogOut, Menu, MessageSquarePlus, Moon, Settings, Sun, Wifi, WifiOff, X,
} from 'lucide-react'
import { useIsMobile } from '../hooks/useIsMobile'
import { useAuthStore } from '../stores/auth'
import { useUiStore } from '../stores/ui'
import { agentApi } from './api'
import ConversationList from './ConversationList'
import MessageThread from './MessageThread'
import Composer from './Composer'
import { useAgentSocket } from './useAgentSocket'
import type {
  AgentInfo, Approval, Attachment, ContextUsage, Conversation, Message, ToolCall,
} from './types'
import './chat.css'

interface StreamingBlock {
  kind: string
  text: string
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
  if (!path || path === '/') return undefined
  return path.split('/').filter(Boolean).pop() || undefined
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

export default function ChatApp({
  hideHeader = false,
  contextPath: contextPathProp,
  onExitChat,
}: {
  hideHeader?: boolean
  contextPath?: string | null
  onExitChat?: () => void
} = {}) {
  const manageHash = contextPathProp === undefined
  const { message, modal } = AntdApp.useApp()
  const isMobile = useIsMobile()
  const username = useAuthStore((state) => state.username)
  const logout = useAuthStore((state) => state.logout)
  const theme = useUiStore((state) => state.theme)
  const toggleTheme = useUiStore((state) => state.toggleTheme)

  const embed = useMemo(
    () => new URLSearchParams(window.location.search).get('embed') === '1',
    [],
  )

  const [conversations, setConversations] = useState<Conversation[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const currentIdRef = useRef<string | null>(null)
  const [currentConv, setCurrentConv] = useState<Conversation | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const seenRef = useRef<Set<number>>(new Set())
  const [streaming, setStreaming] = useState<Record<string, StreamingBlock>>({})
  const streamingRef = useRef<Record<string, StreamingBlock>>({})
  const [tools, setTools] = useState<ToolCall[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null)
  const [agentInfo, setAgentInfo] = useState<AgentInfo | null>(null)
  const [status, setStatus] = useState('idle')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(!isMobile && !embed)
  const [autoScroll, setAutoScroll] = useState(true)
  const [contextPath, setContextPath] = useState<string | null>(() =>
    contextPathProp !== undefined ? contextPathProp : readContextFromHash(),
  )

  useEffect(() => {
    if (contextPathProp === undefined) return
    setContextPath(contextPathProp)
  }, [contextPathProp])

  const syncHash = useCallback(
    (id: string | null, context: string | null = contextPath) => {
      if (manageHash) setHashId(id, context)
    },
    [contextPath, manageHash],
  )
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsModel, setSettingsModel] = useState('')
  const [settingsEffort, setSettingsEffort] = useState('default')
  const [settingsMode, setSettingsMode] = useState('standard')
  const [settingsMaxTurns, setSettingsMaxTurns] = useState<number | null>(null)
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const bootRef = useRef(false)
  const sendRef = useRef<(tag: string, body?: Record<string, unknown>) => boolean>(
    () => false,
  )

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

  const resetConversationState = useCallback(() => {
    currentIdRef.current = null
    setCurrentId(null)
    setCurrentConv(null)
    setMessages([])
    seenRef.current = new Set()
    streamingRef.current = {}
    setStreaming({})
    setTools([])
    setApprovals([])
    setContextUsage(null)
    setError(null)
    syncHash(null, contextPath)
  }, [contextPath, syncHash])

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
        created_at: Date.now(),
      },
    ])
  }, [])

  const handleEvent = useCallback(
    (tag: string, body: Record<string, unknown>) => {
      const activeId = currentIdRef.current
      const belongs = !body.conversation_id || body.conversation_id === activeId

      switch (tag) {
        case 'agent_hello':
          setAgentInfo(body as AgentInfo)
          break
        case 'agent_conversations':
          setConversations((body.conversations as Conversation[]) || [])
          break
        case 'agent_conversation_created':
        case 'agent_conversation_updated':
          upsertConversation(body as unknown as Conversation)
          break
        case 'agent_conversation_deleted':
          setConversations((previous) =>
            previous.filter((item) => item.id !== body.conversation_id),
          )
          if (body.conversation_id === activeId) resetConversationState()
          break
        case 'agent_history': {
          const conversation = body.conversation as Conversation | undefined
          if (!conversation || conversation.id !== activeId) return
          setCurrentConv(conversation)
          const historyMessages = (body.messages as Message[]) || []
          setMessages(historyMessages)
          seenRef.current = new Set(historyMessages.map((item) => item.id))
          streamingRef.current = {}
          setStreaming({})
          setTools((body.tool_calls as ToolCall[]) || [])
          setApprovals((body.pending_approvals as Approval[]) || [])
          setContextUsage((body.context_usage as ContextUsage | null | undefined) ?? null)
          break
        }
        case 'agent_turn_started':
          setBusy(true)
          setStatus('running')
          setError(null)
          break
        case 'agent_status':
          setStatus(String(body.status || 'idle'))
          break
        case 'agent_block_start': {
          if (!belongs) return
          const key = String(body.message_id ?? '')
          if (!key) return
          const next = {
            ...streamingRef.current,
            [key]: { kind: String(body.kind || 'text'), text: '' },
          }
          streamingRef.current = next
          setStreaming(next)
          break
        }
        case 'agent_delta': {
          if (!belongs) return
          const key = String(body.message_id ?? '')
          if (!key) return
          const current = streamingRef.current[key] || {
            kind: String(body.kind || 'text'),
            text: '',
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
                    error: body.is_error ? String(body.content || '执行失败') : null,
                    result: { content: String(body.content || '') },
                    finished_at: Date.now(),
                  }
                : item,
            ),
          )
          break
        }
        case 'agent_approval_request': {
          if (!belongs) return
          const approval = body as unknown as Approval
          if (!approval?.approval_id) return
          setApprovals((previous) =>
            previous.some((item) => (item.id || item.approval_id) === approval.approval_id)
              ? previous
              : [...previous, approval],
          )
          break
        }
        case 'agent_approval_resolved':
          setApprovals((previous) =>
            previous.filter(
              (item) => (item.id || item.approval_id) !== body.approval_id,
            ),
          )
          break
        case 'agent_turn_complete':
          setBusy(false)
          setStatus('idle')
          void agentApi
            .conversations()
            .then((list) => setConversations(list))
            .catch(() => undefined)
          break
        case 'agent_error':
          setError(String(body.message || 'AI 请求失败'))
          message.error(String(body.message || 'AI 请求失败'))
          break
        case 'agent_context_usage':
          setContextUsage(body as ContextUsage)
          break
        case 'pong':
          break
        default:
          break
      }
    },
    [finalizeStreaming, message, resetConversationState, upsertConversation],
  )

  const socket = useAgentSocket(handleEvent)
  useEffect(() => {
    sendRef.current = socket.send
  }, [socket.send])

  const selectConversation = useCallback(
    async (conversation: Conversation) => {
      currentIdRef.current = conversation.id
      setCurrentId(conversation.id)
      setCurrentConv(conversation)
      setMessages([])
      seenRef.current = new Set()
      streamingRef.current = {}
      setStreaming({})
      setTools([])
      setApprovals([])
      setContextUsage(null)
      setError(null)
      const nextContext = conversation.context_path || contextPath || null
      setContextPath(nextContext)
      syncHash(conversation.id, nextContext)
      if (isMobile) setSidebarOpen(false)

      try {
        const history = await agentApi.history(conversation.id)
        if (currentIdRef.current !== conversation.id) return
        setCurrentConv(history.conversation)
        setMessages(history.messages || [])
        seenRef.current = new Set((history.messages || []).map((item) => item.id))
        setTools(history.tool_calls || [])
        setApprovals(history.pending_approvals || [])
        setContextUsage((history.context_usage as ContextUsage | undefined) ?? null)
      } catch (reason) {
        setError(errorText(reason))
      }
      sendRef.current('agent_subscribe', { conversation_id: conversation.id })
    },
    [isMobile, contextPath, syncHash],
  )

  useEffect(() => {
    if (bootRef.current) return
    bootRef.current = true
    void (async () => {
      try {
        const list = await agentApi.conversations()
        setConversations(list)
        const hashId = readHashId()
        let target: Conversation | null = null
        if (contextPath) {
          target =
            list.find((item) => (item.context_path || null) === contextPath) || null
          if (!target) {
            const created = await agentApi.createConversation(contextTitle(contextPath), contextPath)
            upsertConversation(created)
            target = created
          }
        } else {
          target =
            (hashId && list.find((item) => item.id === hashId)) || list[0] || null
        }
        if (target) await selectConversation(target)
      } catch (reason) {
        setError(`加载对话失败：${errorText(reason)}`)
      }
    })()
  }, [contextPath, selectConversation, upsertConversation])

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
      const conversation = await agentApi.createConversation(contextTitle(contextPath), contextPath)
      upsertConversation(conversation)
      await selectConversation(conversation)
      setDraft('')
      setAttachments([])
    } catch (reason) {
      message.error(`新建对话失败：${errorText(reason)}`)
    }
  }, [contextPath, message, selectConversation, upsertConversation])

  const sendMessage = useCallback(async () => {
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    if (!socket.connected) {
      message.warning('AI 服务正在连接，请稍候')
      return
    }
    setSending(true)
    try {
      let conversationId = currentIdRef.current
      if (!conversationId) {
        const created = await agentApi.createConversation(contextTitle(contextPath), contextPath)
        conversationId = created.id
        currentIdRef.current = created.id
        setCurrentId(created.id)
        setCurrentConv(created)
        upsertConversation(created)
        syncHash(created.id, contextPath)
        sendRef.current('agent_subscribe', { conversation_id: created.id })
      }
      const composed = contextPath ? `当前目录：${contextPath}\n${text}` : text
      const ok = sendRef.current('agent_send', {
        conversation_id: conversationId,
        text: composed,
        attachments: attachments.map((item) => ({
          stored_name: item.stored_name,
          name: item.name,
        })),
      })
      if (!ok) throw new Error('WebSocket 未连接')
      setDraft('')
      setAttachments([])
      setAutoScroll(true)
    } catch (reason) {
      message.error(`发送失败：${errorText(reason)}`)
    } finally {
      setSending(false)
    }
  }, [attachments, contextPath, draft, message, socket.connected, syncHash, upsertConversation])

  const stopTurn = useCallback(() => {
    if (!currentIdRef.current) return
    sendRef.current('agent_cancel', { conversation_id: currentIdRef.current })
  }, [])

  const uploadFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        try {
          const uploaded = await agentApi.upload(file)
          setAttachments((previous) => [...previous, uploaded])
        } catch (reason) {
          message.error(`上传 ${file.name} 失败：${errorText(reason)}`)
        }
      }
    },
    [message],
  )

  const decideApproval = useCallback(
    (approvalId: string, decision: string) => {
      if (!approvalId) return
      const ok = sendRef.current('agent_approval_response', {
        approval_id: approvalId,
        decision,
        note: decision === 'deny' ? '用户在界面拒绝' : undefined,
      })
      if (!ok) {
        message.error('连接已断开，无法提交审批')
        return
      }
      setApprovals((previous) =>
        previous.filter((item) => (item.id || item.approval_id) !== approvalId),
      )
    },
    [message],
  )

  const openSettings = useCallback(() => {
    if (!currentConv) {
      message.info('先创建或选择一个对话')
      return
    }
    setSettingsModel(currentConv.model || '')
    setSettingsEffort(currentConv.effort || 'default')
    setSettingsMode(currentConv.permission_mode || 'standard')
    setSettingsMaxTurns(currentConv.max_turns ?? null)
    setSettingsOpen(true)
  }, [currentConv, message])

  const saveSettings = useCallback(async () => {
    if (!currentConv) return
    setSettingsSaving(true)
    try {
      const updated = await agentApi.updateSettings(currentConv.id, {
        model: settingsModel.trim() || null,
        effort: settingsEffort === 'default' ? null : settingsEffort,
        permission_mode: settingsMode,
        max_turns: settingsMaxTurns,
      })
      setCurrentConv((previous) => ({ ...(previous || currentConv), ...updated }))
      upsertConversation(updated)
      setSettingsOpen(false)
      message.success('设置已保存')
    } catch (reason) {
      message.error(`保存失败：${errorText(reason)}`)
    } finally {
      setSettingsSaving(false)
    }
  }, [
    currentConv, message, settingsEffort, settingsMaxTurns, settingsMode,
    settingsModel, upsertConversation,
  ])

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
      message.error(`重命名失败：${errorText(reason)}`)
    }
  }, [message, renameTarget, renameValue, upsertConversation])

  const confirmDelete = useCallback(
    (conversation: Conversation) => {
      modal.confirm({
        title: '删除这个对话？',
        content: `「${conversation.title || '新对话'}」及其消息记录会被删除。`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          try {
            await agentApi.remove(conversation.id)
            setConversations((previous) =>
              previous.filter((item) => item.id !== conversation.id),
            )
            if (currentIdRef.current === conversation.id) resetConversationState()
          } catch (reason) {
            message.error(`删除失败：${errorText(reason)}`)
          }
        },
      })
    },
    [message, modal, resetConversationState],
  )

  const statusText = STATUS_TEXT[status] || status
  const usage = contextUsage?.percentage

  const filesHref = contextPath ? `/file/#${encodeHashPath(contextPath)}` : '/file/'

  const sidebarBrand = (
    <div className="dragon-chat-brand">
      <span className="dragon-chat-brand-mark"><Bot size={15} /></span>
      <div>
        <strong>Dragon AI</strong>
        <small>文件与服务助手</small>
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

  const sidebarContent = (
    <>
      <ConversationList
        conversations={conversations}
        currentId={currentId}
        onSelect={(conversation) => void selectConversation(conversation)}
        onCreate={() => void createConversation()}
        onRename={openRename}
        onDelete={confirmDelete}
      />
      <div className="dragon-chat-sidebar-footer">
        {onExitChat ? (
          <button
            type="button"
            className="dragon-chat-sidebar-link dragon-chat-sidebar-button"
            onClick={onExitChat}
          >
            <FolderOpen size={15} /> 文件视图
          </button>
        ) : (
          <a className="dragon-chat-sidebar-link" href={filesHref}>
            <FolderOpen size={15} /> 我的文件
          </a>
        )}
        <div className="dragon-chat-sidebar-user">
          <span title={username || ''}>{username || '未登录'}</span>
          <div className="dragon-chat-sidebar-actions">
            <Tooltip title="对话设置">
              <Button
                type="text"
                size="small"
                icon={<Settings size={15} />}
                onClick={openSettings}
              />
            </Tooltip>
            <Tooltip title={theme === 'dark' ? '切换到浅色' : '切换到深色'}>
              <Button
                type="text"
                size="small"
                icon={theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
                onClick={toggleTheme}
              />
            </Tooltip>
            <Tooltip title="退出登录">
              <Button type="text" size="small" icon={<LogOut size={15} />} onClick={logout} />
            </Tooltip>
          </div>
        </div>
      </div>
    </>
  )

  return (
    <div className={`dragon-chat${hideHeader ? ' dragon-chat-in-view' : ''}${embed ? ' embed' : ''}`}>
      {!hideHeader && (
      <header className="dragon-chat-header">
        <div className="dragon-chat-header-left">
          {isMobile && (
            <Button type="text" icon={<Menu size={18} />} onClick={() => setSidebarOpen(true)} />
          )}
          <div className="dragon-chat-title">
            {currentConv?.title || 'AI 对话'}
            <span className={`dragon-chat-conn ${socket.connected ? 'online' : 'offline'}`}>
              {socket.connected ? <Wifi size={13} /> : <WifiOff size={13} />}
              {socket.connected ? statusText : '离线'}
            </span>
          </div>
        </div>
        <div className="dragon-chat-header-right">
          {typeof usage === 'number' && (
            <Tooltip title={`上下文 ${contextUsage?.total_tokens || 0} / ${contextUsage?.max_tokens || 0}`}>
              <Tag color={usage > 80 ? 'orange' : 'blue'}>{usage}%</Tag>
            </Tooltip>
          )}
          {agentInfo?.is_superadmin && <Tag color="gold">SuperAdmin</Tag>}
          <Tooltip title="新对话">
            <Button
              type="text"
              icon={<MessageSquarePlus size={18} />}
              onClick={() => void createConversation()}
            />
          </Tooltip>
          {embed && (
            <Tooltip title="对话设置">
              <Button type="text" icon={<Settings size={18} />} onClick={openSettings} />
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
                <span>{currentConv?.title || 'AI 对话'}</span>
                <span className={`dragon-chat-conn ${socket.connected ? 'online' : 'offline'}`}>
                  {socket.connected ? <Wifi size={13} /> : <WifiOff size={13} />}
                  {socket.connected ? statusText : '离线'}
                </span>
                {contextPath && (
                  <Tag className="dragon-chat-context-tag" title={contextPath}>
                    {contextPath}
                  </Tag>
                )}
              </div>
              <div className="dragon-chat-subheader-actions">
                {typeof usage === 'number' && (
                  <Tooltip
                    title={`上下文 ${contextUsage?.total_tokens || 0} / ${contextUsage?.max_tokens || 0}`}
                  >
                    <Tag color={usage > 80 ? 'orange' : 'blue'}>{usage}%</Tag>
                  </Tooltip>
                )}
                {agentInfo?.is_superadmin && <Tag color="gold">SuperAdmin</Tag>}
                <Tooltip title="新对话">
                  <Button
                    type="text"
                    icon={<MessageSquarePlus size={18} />}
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

        {contextPath && (
          <div className="dragon-chat-context">
            <span>当前目录：{contextPath}</span>
            <button type="button" onClick={() => setContextPath(null)} aria-label="清除上下文">
              <X size={14} />
            </button>
          </div>
        )}

        <MessageThread
          messages={messages}
          streaming={streaming}
          tools={tools}
          approvals={approvals}
          onDecide={decideApproval}
          onSuggestion={(text) => setDraft(text)}
          autoScroll={autoScroll}
          onScrollState={setAutoScroll}
        />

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
        />
        </main>
      </div>

      <Modal
        title="对话设置"
        open={settingsOpen}
        onCancel={() => setSettingsOpen(false)}
        onOk={() => void saveSettings()}
        confirmLoading={settingsSaving}
        okText="保存"
        cancelText="取消"
      >
        <div className="dragon-chat-settings">
          <label>
            <span>模型</span>
            <Input
              value={settingsModel}
              placeholder="留空使用默认模型"
              onChange={(event) => setSettingsModel(event.target.value)}
            />
          </label>
          <label>
            <span>推理深度</span>
            <Select
              value={settingsEffort}
              onChange={setSettingsEffort}
              options={[
                { value: 'default', label: '默认' },
                { value: 'low', label: 'low' },
                { value: 'medium', label: 'medium' },
                { value: 'high', label: 'high' },
                { value: 'xhigh', label: 'xhigh' },
                { value: 'max', label: 'max' },
              ]}
            />
          </label>
          <label>
            <span>最大轮数</span>
            <InputNumber
              min={1}
              max={500}
              value={settingsMaxTurns}
              placeholder="默认"
              onChange={(value) => setSettingsMaxTurns(value)}
              style={{ width: '100%' }}
            />
          </label>
          <label>
            <span>权限模式</span>
            <Select
              value={settingsMode}
              onChange={setSettingsMode}
              options={[
                { value: 'standard', label: '标准：危险操作需要确认' },
                { value: 'auto', label: '自动：低风险自动执行' },
                { value: 'bypass', label: 'Bypass：跳过确认（高风险）' },
              ]}
            />
          </label>
          {settingsMode === 'bypass' && (
            <Alert
              type="warning"
              showIcon
              message="Bypass 模式会跳过大部分确认，仅建议在你完全信任当前任务时使用。"
            />
          )}
        </div>
      </Modal>

      <Modal
        title="重命名对话"
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void saveRename()}
        okText="保存"
        cancelText="取消"
      >
        <Input
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onPressEnter={() => void saveRename()}
          maxLength={100}
        />
      </Modal>
    </div>
  )
}
