import { useRef, useState } from 'react'
import { Button, Input, Tooltip } from 'antd'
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
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)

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
          placeholder={connected ? '输入消息，Enter 发送，Shift+Enter 换行' : '正在连接 AI 服务…'}
          autoSize={{ minRows: 1, maxRows: 6 }}
          onKeyDown={(event) => {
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
      <div className="dragon-chat-composer-hint">
        {busy ? 'AI 正在执行…' : uploading ? '附件上传中…' : '文件操作与命令执行会先请求确认'}
      </div>
    </div>
  )
}
