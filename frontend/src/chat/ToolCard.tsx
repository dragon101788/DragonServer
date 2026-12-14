import { memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  FileText,
  Globe,
  ListTodo,
  Loader2,
  Pencil,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react'
import { Tag } from 'antd'
import type { TodoItem, ToolCall } from './types'

const MAX_DIFF_LINES = 600
const MAX_CODE_LINES = 200
const MAX_BODY_CHARS = 14000

interface DiffLine {
  kind: 'add' | 'del' | 'same'
  text: string
}

function pretty(value: unknown, limit = 5000): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return text.length > limit ? `${text.slice(0, limit)}\n…` : text
  } catch {
    return String(value ?? '')
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > 200_000) {
    return [
      ...a.map((text) => ({ kind: 'del' as const, text })),
      ...b.map((text) => ({ kind: 'add' as const, text })),
    ]
  }
  const dp: number[][] = Array.from(
    { length: a.length + 1 },
    () => new Array<number>(b.length + 1).fill(0),
  )
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ kind: 'del', text: a[i] })
      i += 1
    } else {
      lines.push({ kind: 'add', text: b[j] })
      j += 1
    }
  }
  while (i < a.length) {
    lines.push({ kind: 'del', text: a[i] })
    i += 1
  }
  while (j < b.length) {
    lines.push({ kind: 'add', text: b[j] })
    j += 1
  }
  return lines
}

function toolIcon(name: string) {
  if (name === 'Bash') return <Terminal size={14} />
  if (name === 'Read' || name === 'Write') return <FileText size={14} />
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    return <Pencil size={14} />
  }
  if (name === 'Grep' || name === 'Glob') return <Search size={14} />
  if (name === 'TodoWrite') return <ListTodo size={14} />
  if (name.startsWith('Web')) return <Globe size={14} />
  return <Wrench size={14} />
}

function toolTarget(tool: ToolCall): string {
  const input = (tool.input || {}) as Record<string, unknown>
  const filePath = asString(input.file_path) || asString(input.notebook_path)
  if (filePath) return filePath
  const pattern = asString(input.pattern)
  if (pattern) return pattern
  const command = asString(input.command)
  if (command) return command.split(/\r?\n/)[0].slice(0, 90)
  const path = asString(input.path)
  if (path) return path
  return ''
}

function riskColor(risk?: string | null): string {
  if (risk === 'high') return 'red'
  if (risk === 'medium') return 'orange'
  return 'green'
}

function DiffBlock({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after])
  if (!before && !after) return null
  const shown = lines.slice(0, MAX_DIFF_LINES)
  return (
    <div className="dragon-diff">
      {shown.map((line, index) => (
        <div className={`dragon-diff-line ${line.kind}`} key={index}>
          <span className="dragon-diff-sign">
            {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
          </span>
          <span className="dragon-diff-text">{line.text || ' '}</span>
        </div>
      ))}
      {lines.length > shown.length && (
        <div className="dragon-diff-more">
          {i18n.t('… 还有 {{count}} 行未显示', { count: lines.length - shown.length })}
        </div>
      )}
    </div>
  )
}

function CodeBlock({
  text,
  numbered = false,
  maxLines = MAX_CODE_LINES,
}: {
  text: string
  numbered?: boolean
  maxLines?: number
}) {
  if (!text) return null
  const clipped = text.length > MAX_BODY_CHARS
  const source = clipped ? text.slice(0, MAX_BODY_CHARS) : text
  const lines = source.split('\n')
  const shown = lines.slice(0, maxLines)
  return (
    <pre className="dragon-tool-code">
      {shown.map((line, index) => (
        <div key={index} className="dragon-tool-code-line">
          {numbered && <span className="dragon-tool-lineno">{index + 1}</span>}
          <span>{line || ' '}</span>
        </div>
      ))}
      {(lines.length > shown.length || clipped) && (
        <div className="dragon-diff-more">{i18n.t('… 输出已截断')}</div>
      )}
    </pre>
  )
}

function TodoMini({ todos }: { todos: TodoItem[] }) {
  if (!todos.length) return null
  return (
    <ul className="dragon-tool-todos">
      {todos.map((item, index) => (
        <li key={`${item.content}-${index}`} className={`dragon-todo-item ${item.status || 'pending'}`}>
          {item.status === 'completed' ? (
            <CheckCircle2 size={13} />
          ) : (
            <span className="dragon-todo-dot" />
          )}
          <span>{item.content}</span>
        </li>
      ))}
    </ul>
  )
}

function ToolCard({ tool }: { tool: ToolCall }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const running = tool.status === 'running'
  const failed = Boolean(tool.error) || tool.status === 'error'
  const resultText =
    (tool.result && (tool.result.content as string | undefined)) || tool.error || ''
  const input = (tool.input || {}) as Record<string, unknown>
  const target = toolTarget(tool)
  const name = tool.tool_name

  // 折叠状态下不构建 body；长会话里几百张工具卡因此只保留 summary。
  const renderBody = () => {
    if (name === 'Edit') {
      return (
        <>
          <div className="dragon-tool-file">{asString(input.file_path)}</div>
          <DiffBlock
            before={asString(input.old_string)}
            after={asString(input.new_string)}
          />
        </>
      )
    }
    if (name === 'MultiEdit') {
      const edits = Array.isArray(input.edits) ? input.edits : []
      return (
        <>
          <div className="dragon-tool-file">{asString(input.file_path)}</div>
          {edits.map((edit, index) => {
            const item = (edit || {}) as Record<string, unknown>
            return (
              <DiffBlock
                key={index}
                before={asString(item.old_string)}
                after={asString(item.new_string)}
              />
            )
          })}
        </>
      )
    }
    if (name === 'Write') {
      return (
        <>
          <div className="dragon-tool-file">{asString(input.file_path)}</div>
          <CodeBlock text={asString(input.content)} numbered />
        </>
      )
    }
    if (name === 'Read') {
      const offset = Number(input.offset) || 0
      const limit = Number(input.limit) || 0
      const range = offset || limit
        ? i18n.t(' · 第 {{start}} 行起{{count}}', {
          start: offset || 1,
          count: limit ? i18n.t('，{{count}} 行', { count: limit }) : '',
        })
        : ''
      return (
        <>
          <div className="dragon-tool-file">
            {asString(input.file_path)}
            <span className="dragon-tool-range">{range}</span>
          </div>
          <CodeBlock text={resultText} />
        </>
      )
    }
    if (name === 'Bash') {
      return (
        <>
          {input.description ? (
            <div className="dragon-tool-label">{String(input.description)}</div>
          ) : null}
          <pre className="dragon-tool-command">
            <span className="dragon-tool-prompt">$</span>
            {asString(input.command)}
          </pre>
          <CodeBlock text={resultText} maxLines={260} />
        </>
      )
    }
    if (name === 'TodoWrite') {
      const todos = Array.isArray(input.todos) ? (input.todos as TodoItem[]) : []
      return <TodoMini todos={todos} />
    }
    return (
      <>
        <div className="dragon-tool-label">{i18n.t('输入')}</div>
        <pre>{pretty(tool.input)}</pre>
        {resultText && (
          <>
            <div className="dragon-tool-label">
              {failed ? <><AlertTriangle size={13} /> {i18n.t('错误')}</> : i18n.t('结果')}
            </div>
            <pre className={failed ? 'is-error' : ''}>{pretty(resultText, 8000)}</pre>
          </>
        )}
      </>
    )
  }

  return (
    <details
      className={`dragon-tool ${failed ? 'is-error' : ''}`}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        <ChevronRight size={15} className="dragon-tool-chevron" />
        {running ? (
          <Loader2 size={15} className="dragon-spin" />
        ) : failed ? (
          <XCircle size={15} />
        ) : (
          <CheckCircle2 size={15} />
        )}
        {toolIcon(name)}
        <span className="dragon-tool-name">{name}</span>
        {target && (
          <span className="dragon-tool-target" title={target}>
            {target}
          </span>
        )}
        {name === 'Bash' && Boolean(input.run_in_background) && (
          <Tag color="blue" style={{ marginInlineStart: 0 }}>
            {t('后台')}
          </Tag>
        )}
        {tool.risk_level && tool.risk_level !== 'low' && (
          <Tag color={riskColor(tool.risk_level)} style={{ marginInlineStart: 0 }}>
            {tool.risk_level}
          </Tag>
        )}
        <span className="dragon-tool-state">
          {running ? t('执行中') : failed ? t('失败') : t('完成')}
        </span>
      </summary>
      {expanded && <div className="dragon-tool-body">{renderBody()}</div>}
    </details>
  )
}

export default memo(ToolCard)
