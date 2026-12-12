import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, Wrench, XCircle } from 'lucide-react'
import { Tag } from 'antd'
import type { ToolCall } from './types'

function pretty(value: unknown, limit = 5000): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return text.length > limit ? `${text.slice(0, limit)}\n…` : text
  } catch {
    return String(value ?? '')
  }
}

function riskColor(risk?: string | null): string {
  if (risk === 'high') return 'red'
  if (risk === 'medium') return 'orange'
  return 'green'
}

export default function ToolCard({ tool }: { tool: ToolCall }) {
  const running = tool.status === 'running'
  const failed = Boolean(tool.error) || tool.status === 'error'
  const resultText =
    (tool.result && (tool.result.content as string | undefined)) || tool.error || ''

  return (
    <details className={`dragon-tool ${failed ? 'is-error' : ''}`}>
      <summary>
        <ChevronRight size={15} className="dragon-tool-chevron" />
        {running ? (
          <Loader2 size={15} className="dragon-spin" />
        ) : failed ? (
          <XCircle size={15} />
        ) : (
          <CheckCircle2 size={15} />
        )}
        <Wrench size={14} />
        <span className="dragon-tool-name">{tool.tool_name}</span>
        {tool.risk_level && tool.risk_level !== 'low' && (
          <Tag color={riskColor(tool.risk_level)} style={{ marginInlineStart: 0 }}>
            {tool.risk_level}
          </Tag>
        )}
        <span className="dragon-tool-state">
          {running ? '执行中' : failed ? '失败' : '完成'}
        </span>
      </summary>
      <div className="dragon-tool-body">
        <div className="dragon-tool-label">输入</div>
        <pre>{pretty(tool.input)}</pre>
        {resultText && (
          <>
            <div className="dragon-tool-label">
              {failed ? <><AlertTriangle size={13} /> 错误</> : '结果'}
            </div>
            <pre className={failed ? 'is-error' : ''}>{pretty(resultText, 8000)}</pre>
          </>
        )}
      </div>
    </details>
  )
}
