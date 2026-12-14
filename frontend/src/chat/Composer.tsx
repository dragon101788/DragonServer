import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button, Input, Tooltip } from 'antd'
import { Paperclip, Send, Square, X } from 'lucide-react'
import { agentFileUrl } from './api'
import type { Attachment } from './types'

export interface SlashCommand {
  id: string
  label: string
  description?: string
  run: () => void
}

export interface FileMatch {
  path: string
  name: string
}

interface MenuItem {
  key: string
  label: string
  description?: string
  run: () => void
}

// 触屏设备没有 Shift/Ctrl 组合键，回车必须只用来换行，发送交给按钮。
function isTouchInput(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
}

export default function Composer({
  value,
  onChange,
  onSend,
  onStop,
  busy,
  attachments,
  onUpload,
  onRemoveAttachment,
  connected,
  settingsBar,
  planMode = false,
  onTogglePlanMode,
  commands = [],
  onSearchFiles,
}: {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  onStop: () => void
  busy: boolean
  attachments: Attachment[]
  onUpload: (files: File[]) => Promise<void>
  onRemoveAttachment: (index: number) => void
  connected: boolean
  settingsBar?: ReactNode
  planMode?: boolean
  onTogglePlanMode?: () => void
  commands?: SlashCommand[]
  onSearchFiles?: (query: string) => Promise<FileMatch[]>
}) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [fileMatches, setFileMatches] = useState<FileMatch[]>([])
  const [searching, setSearching] = useState(false)
  const { message } = AntdApp.useApp()

  const pickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploading(true)
    try {
      await onUpload(Array.from(files))
    } finally {
      setUploading(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  const slashQuery = !dismissed && value.startsWith('/') && !value.includes('\n')
    ? value.slice(1)
    : null
  const slashItems = slackFilter(commands, slashQuery)
  const mention = !dismissed ? /(?:^|\s)@([^\s@]*)$/.exec(value) : null
  const mentionQuery = mention ? mention[1] : ''
  const showFileMenu = Boolean(mention && onSearchFiles && mentionQuery.length > 0)

  useEffect(() => {
    if (!showFileMenu || !onSearchFiles) {
      setFileMatches([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      setSearching(true)
      void onSearchFiles(mentionQuery)
        .then((items) => {
          if (!cancelled) setFileMatches(items.slice(0, 20))
        })
        .catch(() => {
          if (!cancelled) setFileMatches([])
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [mentionQuery, onSearchFiles, showFileMenu])

  useEffect(() => {
    setActiveIndex(0)
  }, [value, showFileMenu, fileMatches.length])

  const insertFile = (file: FileMatch) => {
    if (!mention) return
    const leading = mention[0].startsWith('@') ? '' : mention[0][0]
    const prefix = value.slice(0, mention.index)
    onChange(`${prefix}${leading}@${file.path} `)
    setDismissed(true)
    setFileMatches([])
  }

  const runCommand = (command: SlashCommand) => {
    setDismissed(true)
    onChange('')
    window.setTimeout(() => command.run(), 0)
  }

  const items: MenuItem[] = showFileMenu
    ? fileMatches.map((file) => ({
      key: `f-${file.path}`,
      label: `@${file.path}`,
      description: file.name === file.path ? undefined : file.name,
      run: () => insertFile(file),
    }))
    : slashItems.map((command) => ({
      key: `c-${command.id}`,
      label: command.label,
      description: command.description,
      run: () => runCommand(command),
    }))
  const menuVisible = !dismissed && (items.length > 0 || (showFileMenu && searching))

  const disabledSend = !connected || uploading || busy || (!value.trim() && attachments.length === 0)

  return (
    <div className="dragon-chat-composer">
      {settingsBar && <div className="dragon-chat-runtime-settings">{settingsBar}</div>}
      {attachments.length > 0 && (
        <div className="dragon-chat-attachments">
          {attachments.map((item, index) => (
            <div className="dragon-chat-attachment" key={item.stored_name}>
              {item.kind === 'image' ? (
                <img src={agentFileUrl(item.stored_name)} alt={item.name} />
              ) : (
                <Paperclip size={16} />
              )}
              <span title={item.name}>{item.name}</span>
              <button
                type="button"
                onClick={() => onRemoveAttachment(index)}
                aria-label={t('移除附件')}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {menuVisible && (
        <div className="dragon-suggestion-menu" role="listbox">
          {items.map((item, index) => (
            <button
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              className={`dragon-suggestion${index === activeIndex ? ' active' : ''}`}
              key={item.key}
              onMouseDown={(event) => {
                event.preventDefault()
                item.run()
              }}
              onMouseEnter={() => setActiveIndex(index)}
            >
              <span className="dragon-suggestion-label">{item.label}</span>
              {item.description && (
                <span className="dragon-suggestion-desc">{item.description}</span>
              )}
            </button>
          ))}
          {items.length === 0 && (
            <div className="dragon-suggestion is-muted">{t('正在搜索文件…')}</div>
          )}
        </div>
      )}

      <div className="dragon-chat-input-row">
        <input
          ref={inputRef}
          type="file"
          hidden
          multiple
          accept="image/*,.pdf,.txt,.md,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
          onChange={(event) => void pickFiles(event.target.files)}
        />
        <Tooltip title={t('添加附件')}>
          <Button
            type="text"
            icon={<Paperclip size={18} />}
            loading={uploading}
            onClick={() => inputRef.current?.click()}
          />
        </Tooltip>
        <Input.TextArea
          value={value}
          onChange={(event) => {
            setDismissed(false)
            onChange(event.target.value)
          }}
          placeholder={
            !connected
              ? t('正在连接 AI 服务…')
              : planMode
                ? t('计划模式：描述目标，AI 会先给出计划，确认后再执行')
                : isTouchInput()
                  ? t('输入消息 · / 命令 · @ 引用文件 · 回车换行')
                  : t('输入消息 · / 命令 · @ 引用文件 · Shift+Enter 换行')
          }
          autoSize={{ minRows: 1, maxRows: 6 }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData?.items || [])
              .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
              .map((item) => item.getAsFile())
              .filter((file): file is File => Boolean(file))
            if (!files.length) return
            event.preventDefault()
            message.loading({
              content: t('已粘贴 {{count}} 张图片，正在上传…', { count: files.length }),
              key: 'chat-paste',
              duration: 0,
            })
            void onUpload(files).finally(() => message.destroy('chat-paste'))
          }}
          onKeyDown={(event) => {
            const touch = isTouchInput()
            if (menuVisible) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActiveIndex((index) => (index + 1) % Math.max(1, items.length))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActiveIndex((index) =>
                  (index - 1 + Math.max(1, items.length)) % Math.max(1, items.length))
                return
              }
              if (!touch && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
                event.preventDefault()
                items[Math.min(activeIndex, items.length - 1)]?.run()
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                setDismissed(true)
                return
              }
            }
            if (event.key === 'Tab' && event.shiftKey) {
              event.preventDefault()
              onTogglePlanMode?.()
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !touch) {
              event.preventDefault()
              if (!disabledSend) onSend()
            }
          }}
        />
        {busy ? (
          <Tooltip title={t('停止本轮')}>
            <Button danger icon={<Square size={16} />} onClick={onStop} />
          </Tooltip>
        ) : (
          <Tooltip title={t('发送')}>
            <Button
              type="primary"
              icon={<Send size={17} />}
              disabled={disabledSend}
              onClick={onSend}
            />
          </Tooltip>
        )}
      </div>
    </div>
  )
}

function slackFilter(commands: SlashCommand[], query: string | null): SlashCommand[] {
  if (query === null) return []
  const lowered = query.trim().toLowerCase()
  if (!lowered) return commands
  return commands.filter((command) => (
    command.id.toLowerCase().startsWith(lowered)
    || command.label.toLowerCase().includes(lowered)
    || (command.description || '').toLowerCase().includes(lowered)
  ))
}
