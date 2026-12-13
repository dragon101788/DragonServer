import { useRef, useState, type ReactNode } from 'react'
import { App as AntdApp, Button, Input, Tooltip } from 'antd'
import { Paperclip, Send, Square, X } from 'lucide-react'
import { agentFileUrl } from './api'
import type { Attachment } from './types'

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
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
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
              <button type="button" onClick={() => onRemoveAttachment(index)} aria-label="移除附件">
                <X size={13} />
              </button>
            </div>
          ))}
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
        <Tooltip title="添加附件">
          <Button
            type="text"
            icon={<Paperclip size={18} />}
            loading={uploading}
            onClick={() => inputRef.current?.click()}
          />
        </Tooltip>
        <Input.TextArea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={
            !connected
              ? '正在连接 AI 服务…'
              : planMode
                ? '计划模式：描述目标，AI 会先给出计划，确认后再执行'
                : '输入消息，Enter 发送 · Shift+Enter 换行 · Ctrl+V 粘贴图片'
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
              content: `已粘贴 ${files.length} 张图片，正在上传…`,
              key: 'chat-paste',
              duration: 0,
            })
            void onUpload(files).finally(() => message.destroy('chat-paste'))
          }}
          onKeyDown={(event) => {
            if (event.key === 'Tab' && event.shiftKey) {
              event.preventDefault()
              onTogglePlanMode?.()
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (!disabledSend) onSend()
            }
          }}
        />
        {busy ? (
          <Tooltip title="停止本轮">
            <Button danger icon={<Square size={16} />} onClick={onStop} />
          </Tooltip>
        ) : (
          <Tooltip title="发送">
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
