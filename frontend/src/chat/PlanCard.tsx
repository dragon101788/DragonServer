import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardList } from 'lucide-react'
import { Button, Tag } from 'antd'
import Markdown from './Markdown'
import { isResolved, resolutionLabel } from './resolved'
import type { Approval, QuestionAnswers } from './types'

function planText(approval: Approval): string {
  if (approval.plan) return approval.plan
  const raw = approval.input?.plan
  if (typeof raw === 'string') return raw
  const fallback = approval.input?.plan_text
  return typeof fallback === 'string' ? fallback : ''
}

export default function PlanCard({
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
  const { t } = useTranslation()
  const [deciding, setDeciding] = useState(false)
  const id = approval.id || approval.approval_id || ''
  const text = useMemo(() => planText(approval), [approval])
  const resolved = isResolved(approval)

  if (resolved) {
    const status = approval.status || ''
    return (
      <div className="dragon-approval dragon-plan resolved">
        <div className="dragon-approval-head">
          <ClipboardList size={18} />
          <div>
            <strong>{t('计划已处理')}</strong>
            <p>{t('该计划已处理，内容保留在对话记录中，可随时展开查看。')}</p>
          </div>
          <Tag color={status === 'allowed' ? 'green' : status === 'denied' ? 'red' : 'default'}>
            {t(resolutionLabel(status))}
          </Tag>
        </div>
        <details className="dragon-plan-resolved">
          <summary>{t('查看计划内容')}</summary>
          {text ? (
            <div className="dragon-plan-body">
              <Markdown text={text} />
            </div>
          ) : (
            <pre className="dragon-plan-raw">
              {JSON.stringify(approval.input || {}, null, 2)}
            </pre>
          )}
        </details>
        {approval.note && (
          <div className="dragon-approval-reason">{approval.note}</div>
        )}
      </div>
    )
  }

  const decide = (decision: string) => {
    if (!id) return
    setDeciding(true)
    onDecide(id, decision)
  }

  return (
    <div className="dragon-approval dragon-plan">
      <div className="dragon-approval-head">
        <ClipboardList size={18} />
        <div>
          <strong>{t('计划已就绪')}</strong>
          <p>{t('批准后 AI 会退出计划模式并开始执行；也可以让它继续完善。')}</p>
        </div>
      </div>
      <div className="dragon-plan-body">
        {text ? (
          <Markdown text={text} />
        ) : (
          <pre className="dragon-plan-raw">
            {JSON.stringify(approval.input || {}, null, 2)}
          </pre>
        )}
      </div>
      <div className="dragon-approval-actions">
        <Button type="primary" loading={deciding} onClick={() => decide('allow_once')}>
          {t('批准并执行')}
        </Button>
        <Button loading={deciding} onClick={() => decide('deny')}>
          {t('继续完善')}
        </Button>
      </div>
    </div>
  )
}
