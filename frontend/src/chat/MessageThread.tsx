import { useEffect, useRef } from 'react'
import { Bot, FileDown, Sparkles, UserRound } from 'lucide-react'
import { Button } from 'antd'
import { agentFileUrl } from './api'
import ApprovalCard from './ApprovalCard'
import Markdown from './Markdown'
import ToolCard from './ToolCard'
import type { Approval, Message, ToolCall } from './types'

interface StreamingBlock {
  kind: string
  text: string
}

export default function MessageThread({
  messages,
  streaming,
  tools,
  approvals,
  onDecide,
  onSuggestion,
  autoScroll,
  onScrollState,
}: {
  messages: Message[]
  streaming: Record<string, StreamingBlock>
  tools: ToolCall[]
  approvals: Approval[]
  onDecide: (approvalId: string, decision: string) => void
  onSuggestion: (text: string) => void
  autoScroll: boolean
  onScrollState: (value: boolean) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)
  const streamEntries = Object.entries(streaming)

  useEffect(() => {
    if (!autoScroll) return
    const container = containerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [messages, streaming, tools, approvals, autoScroll])

  const handleScroll = () => {
    const container = containerRef.current
    if (!container) return
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight
    onScrollState(distance < 80)
  }

  const empty = messages.length === 0 && streamEntries.length === 0

  return (
    <div className="dragon-chat-messages" ref={containerRef} onScroll={handleScroll}>
      {empty ? (
        <div className="dragon-chat-empty">
          <div className="dragon-chat-empty-mark">
            <Sparkles size={28} />
          </div>
          <h2>开始和 AI 对话</h2>
          <p>可以帮你整理文件、查找内容、管理托管服务，或部署轻量项目。</p>
          <div className="dragon-chat-suggestions">
            {[
              '帮我看看当前目录，整理一下文件结构',
              '列出当前托管的服务，并告诉我哪些没在运行',
              '找一个我最近上传的文档，总结它的内容',
              '把这个目录里的图片按日期分类',
            ].map((text) => (
              <Button key={text} onClick={() => onSuggestion(text)}>
                {text}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <div className="dragon-chat-thread">
          {messages.map((message) => {
            const content = message.content || {}
            if (message.role === 'user') {
              return (
                <div className="dragon-msg user" key={`m-${message.id}`}>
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
                <div className="dragon-msg-notice" key={`m-${message.id}`}>
                  {content.text || ''}
                </div>
              )
            }

            return (
              <div className="dragon-msg assistant" key={`m-${message.id}`}>
                <span className="dragon-msg-avatar">
                  <Bot size={17} />
                </span>
                {message.kind === 'thinking' ? (
                  <details className="dragon-thinking">
                    <summary>思考过程</summary>
                    <Markdown text={content.text || ''} />
                  </details>
                ) : (
                  <div className="dragon-msg-body">
                    <Markdown text={content.text || ''} />
                  </div>
                )}
              </div>
            )
          })}

          {streamEntries.map(([messageId, block]) => (
            <div className="dragon-msg assistant" key={`s-${messageId}`}>
              <span className="dragon-msg-avatar">
                <Bot size={17} />
              </span>
              {block.kind === 'thinking' ? (
                <details className="dragon-thinking" open>
                  <summary>思考过程</summary>
                  <Markdown text={block.text} />
                </details>
              ) : (
                <div className="dragon-msg-body dragon-streaming">
                  <Markdown text={block.text} />
                  <span className="dragon-cursor" />
                </div>
              )}
            </div>
          ))}

          {tools.length > 0 && (
            <div className="dragon-tools">
              <div className="dragon-tools-title">工具调用</div>
              {tools.map((tool) => (
                <ToolCard tool={tool} key={tool.tool_use_id} />
              ))}
            </div>
          )}

          {approvals.map((approval) => (
            <ApprovalCard
              approval={approval}
              key={approval.id || approval.approval_id}
              onDecide={onDecide}
            />
          ))}

          <div ref={endRef} />
        </div>
      )}
    </div>
  )
}
