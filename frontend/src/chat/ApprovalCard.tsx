import { useState } from 'react'
import { AlertTriangle, ShieldAlert } from 'lucide-react'
import { Button, Tag } from 'antd'
import PlanCard from './PlanCard'
import QuestionCard from './QuestionCard'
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
}: {
  approval: Approval
  onDecide: (
    approvalId: string,
    decision: string,
    answers?: QuestionAnswers,
  ) => void
}) {
  const [deciding, setDeciding] = useState(false)
  const risk = approval.risk_level || 'medium'

  if (approval.tool_name === 'AskUserQuestion' || approval.kind === 'question') {
    return <QuestionCard approval={approval} onDecide={onDecide} />
  }

  if (approval.tool_name === 'ExitPlanMode' || approval.kind === 'plan') {
    return <PlanCard approval={approval} onDecide={onDecide} />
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
          <strong>需要确认：{approval.tool_name}</strong>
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
          允许一次
        </Button>
        {approval.can_always_allow && (
          <Button loading={deciding} onClick={() => decide('allow_always')}>
            始终允许
          </Button>
        )}
        <Button danger loading={deciding} onClick={() => decide('deny')}>
          拒绝
        </Button>
      </div>
    </div>
  )
}
