import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HelpCircle } from 'lucide-react'
import {
  Button,
  Checkbox,
  Input,
  InputNumber,
  Radio,
  Tag,
} from 'antd'
import { isResolved, resolutionLabel } from './resolved'
import type { Approval, Question, QuestionAnswers } from './types'

type DecisionHandler = (
  approvalId: string,
  decision: string,
  answers?: QuestionAnswers,
) => void

function parseQuestions(approval: Approval): Question[] {
  if (Array.isArray(approval.questions) && approval.questions.length) {
    return approval.questions
  }
  const raw = approval.input?.questions
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is Question => {
    return Boolean(item) && typeof item === 'object'
  })
}

export default function QuestionCard({
  approval,
  onDecide,
  toolResult,
}: {
  approval: Approval
  onDecide: DecisionHandler
  /** 旧记录没有保存 answers 时，展示 CLI 返回的原始回答文本。 */
  toolResult?: string
}) {
  const { t } = useTranslation()
  const questions = useMemo(() => parseQuestions(approval), [approval])
  const [single, setSingle] = useState<Record<number, string>>({})
  const [multi, setMulti] = useState<Record<number, string[]>>({})
  const [custom, setCustom] = useState<Record<number, string>>({})
  const [deciding, setDeciding] = useState(false)

  const id = approval.id || approval.approval_id || ''
  const resolved = isResolved(approval)

  if (resolved) {
    const status = approval.status || ''
    const answers = approval.answers || {}
    const hasAnswers = Object.keys(answers).length > 0
    return (
      <div className="dragon-approval dragon-question resolved">
        <div className="dragon-approval-head">
          <HelpCircle size={18} />
          <div>
            <strong>{approval.summary || t('AI 想请你做选择')}</strong>
            <p>{t('你的选择已记录，本轮对话会继续使用这些答案。')}</p>
          </div>
          <Tag color={status === 'allowed' ? 'green' : status === 'denied' ? 'red' : 'default'}>
            {t(resolutionLabel(status, true))}
          </Tag>
        </div>

        {questions.map((question, index) => {
          const value = answers[question.question]
          const values = Array.isArray(value) ? value : value ? [value] : []
          return (
            <div className="dragon-question-item" key={`${question.question}-${index}`}>
              <div className="dragon-question-title">
                {question.header && <Tag>{question.header}</Tag>}
                <span>{question.question}</span>
              </div>
              <div className="dragon-question-answers">
                {values.length > 0 ? (
                  values.map((answer) => <Tag key={answer}>{answer}</Tag>)
                ) : (
                  <span className="dragon-question-empty">
                    {t(resolutionLabel(status, true))}
                  </span>
                )}
              </div>
            </div>
          )
        })}

        {!hasAnswers && toolResult && (
          <details className="dragon-question-raw">
            <summary>{t('查看 AI 收到的回答')}</summary>
            <pre>{toolResult}</pre>
          </details>
        )}
      </div>
    )
  }

  const submit = () => {
    if (!id) return
    const answers: QuestionAnswers = {}
    questions.forEach((question, index) => {
      const freeText = (custom[index] || '').trim()
      if (question.multiSelect) {
        const picked = [...(multi[index] || [])]
        if (freeText) picked.push(freeText)
        if (picked.length) answers[question.question] = picked
        return
      }
      const value = freeText || (single[index] || '').trim()
      if (value) answers[question.question] = value
    })
    setDeciding(true)
    onDecide(id, 'allow_once', answers)
  }

  const skip = () => {
    if (!id) return
    setDeciding(true)
    onDecide(id, 'skip')
  }

  const chooseSingle = (index: number, value: string) => {
    setSingle((previous) => ({ ...previous, [index]: value }))
    setCustom((previous) => {
      if (!previous[index]) return previous
      const next = { ...previous }
      delete next[index]
      return next
    })
  }

  return (
    <div className="dragon-approval dragon-question">
      <div className="dragon-approval-head">
        <HelpCircle size={18} />
        <div>
          <strong>{approval.summary || t('AI 想请你做选择')}</strong>
          <p>{t('回答后会继续执行，不会中断当前对话。')}</p>
        </div>
      </div>

      {questions.map((question, index) => {
        const kind = question.kind || 'choice'
        const options = question.options || []
        const selected = single[index] || ''
        return (
          <div className="dragon-question-item" key={`${question.question}-${index}`}>
            <div className="dragon-question-title">
              {question.header && <Tag>{question.header}</Tag>}
              <span>{question.question}</span>
            </div>
            {question.description && (
              <p className="dragon-question-desc">{question.description}</p>
            )}

            {kind === 'text' && (
              <Input.TextArea
                value={custom[index] || ''}
                placeholder={question.placeholder || t('输入你的回答')}
                autoSize={{ minRows: 2, maxRows: 6 }}
                onChange={(event) =>
                  setCustom((previous) => ({ ...previous, [index]: event.target.value }))
                }
              />
            )}

            {kind === 'number' && (
              <div className="dragon-question-number">
                <InputNumber
                  value={selected ? Number(selected) : question.defaultValue}
                  min={question.min}
                  max={question.max}
                  step={question.step}
                  onChange={(value) =>
                    setSingle((previous) => ({
                      ...previous,
                      [index]: value === null || value === undefined ? '' : String(value),
                    }))
                  }
                />
                {question.unit && <span>{question.unit}</span>}
              </div>
            )}

            {kind === 'choice' && question.multiSelect && (
              <Checkbox.Group
                className="dragon-question-options"
                value={multi[index] || []}
                onChange={(values) =>
                  setMulti((previous) => ({
                    ...previous,
                    [index]: values as string[],
                  }))
                }
              >
                {options.map((option) => (
                  <Checkbox key={option.label} value={option.label}>
                    <span className="dragon-question-option-label">{option.label}</span>
                    {option.description && (
                      <span className="dragon-question-option-desc">
                        {option.description}
                      </span>
                    )}
                  </Checkbox>
                ))}
              </Checkbox.Group>
            )}

            {kind === 'choice' && !question.multiSelect && (
              <Radio.Group
                className="dragon-question-options"
                value={selected}
                onChange={(event) => chooseSingle(index, event.target.value)}
              >
                {options.map((option) => (
                  <Radio key={option.label} value={option.label}>
                    <span className="dragon-question-option-label">{option.label}</span>
                    {option.description && (
                      <span className="dragon-question-option-desc">
                        {option.description}
                      </span>
                    )}
                  </Radio>
                ))}
              </Radio.Group>
            )}

            {kind === 'choice' && (
              <Input
                className="dragon-question-custom"
                value={custom[index] || ''}
                placeholder={t('或输入自己的答案（可选）')}
                onChange={(event) => {
                  const value = event.target.value
                  setCustom((previous) => ({ ...previous, [index]: value }))
                  // 输入自定义答案时清掉选项；不能复用 chooseSingle，它会连自定义值一起删掉。
                  if (value.trim()) {
                    setSingle((previous) => {
                      if (!previous[index]) return previous
                      const next = { ...previous }
                      delete next[index]
                      return next
                    })
                  }
                }}
              />
            )}
          </div>
        )
      })}

      <div className="dragon-approval-actions">
        <Button type="primary" loading={deciding} onClick={submit}>
          {t('提交')}
        </Button>
        <Button loading={deciding} onClick={skip}>
          {t('跳过')}
        </Button>
      </div>
    </div>
  )
}
