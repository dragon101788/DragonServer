import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
} from 'antd'
import { Bot, RefreshCw, Save } from 'lucide-react'
import { getAiDefaults, saveAiDefaults } from '../../api/server'

export default function AiDefaultsPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const effortOptions = [
    { value: '', label: t('跟随 CLI / 用户设置') },
    { value: 'low', label: 'low' },
    { value: 'medium', label: 'medium' },
    { value: 'high', label: 'high' },
    { value: 'xhigh', label: 'xhigh' },
    { value: 'max', label: 'max' },
  ]
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [maxConcurrent, setMaxConcurrent] = useState<number | null>(2)
  const [approvalTimeout, setApprovalTimeout] = useState<number | null>(300)
  const [questionTimeout, setQuestionTimeout] = useState<number | null>(0)
  const [idleTimeout, setIdleTimeout] = useState<number | null>(30)
  const [imageBlocks, setImageBlocks] = useState(true)
  const [bashReadonly, setBashReadonly] = useState(true)
  const [saving, setSaving] = useState(false)

  const query = useQuery({
    queryKey: ['serverAiDefaults'],
    queryFn: getAiDefaults,
    enabled: active,
  })
  const data = query.data

  useEffect(() => {
    if (!data) return
    setModel(data.model || '')
    setEffort(data.effort || '')
    setMaxConcurrent(data.max_concurrent_turns)
    setApprovalTimeout(data.approval_timeout_sec)
    setQuestionTimeout(data.question_timeout_sec)
    setIdleTimeout(data.idle_timeout_min)
    setImageBlocks(data.image_blocks)
    setBashReadonly(data.bash_readonly_auto)
  }, [data])

  const save = async () => {
    setSaving(true)
    try {
      await saveAiDefaults({
        model: model.trim(),
        effort,
        max_concurrent_turns: Number(maxConcurrent ?? 2),
        approval_timeout_sec: Number(approvalTimeout ?? 300),
        question_timeout_sec: Number(questionTimeout ?? 0),
        idle_timeout_min: Number(idleTimeout ?? 30),
        image_blocks: imageBlocks,
        bash_readonly_auto: bashReadonly,
      })
      message.success(t('AI 默认设置已保存'))
      await query.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }

  if (query.isLoading) {
    return (
      <div className="ss-center">
        <Spin />
      </div>
    )
  }

  if (query.isError) {
    return (
      <Alert
        type="error"
        showIcon
        message={t('读取 AI 设置失败')}
        description={query.error instanceof Error ? query.error.message : t('请检查后端服务')}
        action={<Button onClick={() => void query.refetch()}>{t('重试')}</Button>}
      />
    )
  }

  return (
    <div className="ss-panel">
      {data?.config_error && (
        <Alert type="error" showIcon message={t('配置文件读取失败：{{error}}', { error: data.config_error })} />
      )}
      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <Bot size={14} /> {t('默认模型')}
          </span>
          <div className="ss-card-value">
            <code>{data?.model || t('跟随 CLI 默认')}</code>
          </div>
          <span className="ss-card-hint">{t('推理深度：{{value}}', { value: data?.effort || t('跟随用户设置') })}</span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('并发与超时')}</span>
          <span className="ss-card-hint">{t('最大并发对话：{{value}}', { value: data?.max_concurrent_turns ?? 2 })}</span>
          <span className="ss-card-hint">{t('审批超时：{{value}} 秒', { value: data?.approval_timeout_sec ?? 300 })}</span>
          <span className="ss-card-hint">
            {t('提问超时：{{value}}', {
              value: data?.question_timeout_sec
                ? t('{{count}} 秒', { count: data.question_timeout_sec })
                : t('不超时'),
            })}
          </span>
          <span className="ss-card-hint">{t('会话空闲超时：{{value}} 分钟', { value: data?.idle_timeout_min ?? 30 })}</span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('AI 能力开关')}</span>
          <div className="ss-card-value">
            {data?.image_blocks ? <Tag color="blue">{t('图片输入')}</Tag> : <Tag>{t('禁用图片输入')}</Tag>}
            {data?.bash_readonly_auto ? <Tag color="green">{t('只读命令自动放行')}</Tag> : <Tag>{t('命令全部审批')}</Tag>}
          </div>
        </div>
      </div>

      <Alert
        type="info"
        showIcon
        style={{ margin: '12px 0' }}
        message={t('这里是服务器级默认值（config/agent.py），用户个人设置里的模型/推理深度会覆盖这里的默认；修改最大并发对话数需要重启 DragonAgent8805 生效。')}
      />

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Form.Item label={t('默认模型（留空跟随 CLI 默认，例如 claude-sonnet-5-5）')}>
          <Input
            value={model}
            autoComplete="off"
            placeholder={t('留空跟随 CLI 默认')}
            onChange={(event) => setModel(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('默认推理深度')}>
          <Select value={effort} options={effortOptions} onChange={setEffort} />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('最大并发对话数（需重启 8805）')}>
            <InputNumber
              min={1}
              max={16}
              value={maxConcurrent}
              onChange={setMaxConcurrent}
            />
          </Form.Item>
          <Form.Item label={t('审批超时（秒）')}>
            <InputNumber
              min={30}
              max={3600}
              value={approvalTimeout}
              onChange={setApprovalTimeout}
            />
          </Form.Item>
          <Form.Item label={t('提问超时（秒，0 表示不超时）')}>
            <InputNumber
              min={0}
              max={86400}
              value={questionTimeout}
              onChange={setQuestionTimeout}
            />
          </Form.Item>
          <Form.Item label={t('会话空闲超时（分钟）')}>
            <InputNumber
              min={1}
              max={1440}
              value={idleTimeout}
              onChange={setIdleTimeout}
            />
          </Form.Item>
        </Space>
        <Space wrap size={20}>
          <Form.Item label={t('启用图片输入')} style={{ marginBottom: 8 }}>
            <Switch checked={imageBlocks} onChange={setImageBlocks} />
          </Form.Item>
          <Form.Item label={t('只读 Bash 命令自动放行')} style={{ marginBottom: 8 }}>
            <Switch checked={bashReadonly} onChange={setBashReadonly} />
          </Form.Item>
        </Space>
        <Space wrap>
          <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
            {t('保存 AI 默认设置')}
          </Button>
          <Button icon={<RefreshCw size={15} />} onClick={() => void query.refetch()}>
            {t('刷新')}
          </Button>
        </Space>
      </Form>
    </div>
  )
}
