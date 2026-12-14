import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ShieldAlert } from 'lucide-react'
import { Button, Tag } from 'antd'
import PlanCard from './PlanCard'
import QuestionCard from './QuestionCard'
import { isResolved, resolutionLabel } from './resolved'
import type { Approval, QuestionAnswers } from './types'

function pretty(value: unknown, limit = 1600): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return text.length > limit ? `${text.slice(0, limit)}\n…` : text
  } catch {
    return String(value ?? '')
  }
}

export default function ApprovalCard({
  approval,
  onDecide,
  toolResult,
}: {
  approval: Approval
  onDecide: (
    approvalId: string,
    decision: string,
    answers?: QuestionAnswers,
  ) => void
  /** 旧审批记录没有保存结构化答案时，用工具结果原文兜底展示。 */
  toolResult?: string
}) {
  const { t } = useTranslation()
  const [deciding, setDeciding] = useState(false)
  const risk = approval.risk_level || 'medium'
  const resolved = isResolved(approval)

  if (approval.tool_name === 'AskUserQuestion' || approval.kind === 'question') {
    return (
      <QuestionCard
        approval={approval}
        onDecide={onDecide}
        toolResult={toolResult}
      />
    )
  }

  if (approval.tool_name === 'ExitPlanMode' || approval.kind === 'plan') {
    return <PlanCard approval={approval} onDecide={onDecide} />
  }

  if (resolved) {
    const status = approval.status || ''
    return (
      <div className="dragon-approval resolved">
        <div className="dragon-approval-head">
          <ShieldAlert size={18} />
          <div>
            <strong>{t('已处理：')}{approval.tool_name}</strong>
            {approval.summary && <p>{approval.summary}</p>}
          </div>
          <Tag color={status === 'allowed' ? 'green' : status === 'denied' ? 'red' : 'default'}>
            {t(resolutionLabel(status))}
          </Tag>
        </div>
        <details className="dragon-approval-resolved-body">
          <summary>{t('查看操作详情')}</summary>
          <pre className="dragon-approval-input">{pretty(approval.input)}</pre>
        </details>
        {approval.note && (
          <div className="dragon-approval-reason">
            <AlertTriangle size={13} /> {approval.note}
          </div>
        )}
      </div>
    )
  }

  const decide = (decision: string) => {
    setDeciding(true)
    onDecide(approval.id || approval.approval_id || '', decision)
  }

  return (
    <div className={`dragon-approval risk-${risk}`}>
      <div className="dragon-approval-head">
        <ShieldAlert size={18} />
        <div>
          <strong>{t('需要确认：')}{approval.tool_name}</strong>
          {approval.summary && <p>{approval.summary}</p>}
        </div>
        <Tag color={risk === 'high' ? 'red' : risk === 'medium' ? 'orange' : 'green'}>
          {risk}
        </Tag>
      </div>
      <pre className="dragon-approval-input">{pretty(approval.input)}</pre>
      {approval.reason && (
        <div className="dragon-approval-reason">
          <AlertTriangle size={13} /> {approval.reason}
        </div>
      )}
      <div className="dragon-approval-actions">
        <Button type="primary" loading={deciding} onClick={() => decide('allow_once')}>
          {t('允许一次')}
        </Button>
        {approval.can_always_allow && (
          <Button loading={deciding} onClick={() => decide('allow_always')}>
            {t('始终允许')}
          </Button>
        )}
        <Button danger loading={deciding} onClick={() => decide('deny')}>
          {t('拒绝')}
        </Button>
      </div>
    </div>
  )
}
