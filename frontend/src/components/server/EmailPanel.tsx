import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
} from 'antd'
import { BellRing, Mail, RefreshCw, Save, Send } from 'lucide-react'
import {
  getEmailStatus,
  saveAlerts,
  saveEmail,
  testEmail,
  type EmailStatusPayload,
  type EmailTestResult,
} from '../../api/server'

type Encryption = 'ssl' | 'starttls' | 'none'

function encryptionOf(email: EmailStatusPayload['email']): Encryption {
  if (email.use_ssl) return 'ssl'
  if (email.use_starttls) return 'starttls'
  return 'none'
}

export default function EmailPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const effortOptions = [
    { value: '', label: t('跟随模型默认') },
    { value: 'low', label: 'low' },
    { value: 'medium', label: 'medium' },
    { value: 'high', label: 'high' },
    { value: 'xhigh', label: 'xhigh' },
    { value: 'max', label: 'max' },
  ]
  const [enabled, setEnabled] = useState(false)
  const [dryRun, setDryRun] = useState(true)
  const [host, setHost] = useState('')
  const [port, setPort] = useState<number | null>(465)
  const [encryption, setEncryption] = useState<Encryption>('ssl')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [subjectPrefix, setSubjectPrefix] = useState('')
  const [followup, setFollowup] = useState(false)

  const [alertsEnabled, setAlertsEnabled] = useState(true)
  const [ignoreServices, setIgnoreServices] = useState('')
  const [cooldownSec, setCooldownSec] = useState<number | null>(900)
  const [maxAlerts, setMaxAlerts] = useState<number | null>(10)
  const [logLines, setLogLines] = useState<number | null>(30)
  const [logMaxBytes, setLogMaxBytes] = useState<number | null>(65536)
  const [retentionDays, setRetentionDays] = useState<number | null>(90)
  const [analysisEnabled, setAnalysisEnabled] = useState(true)
  const [analysisModel, setAnalysisModel] = useState('haiku')
  const [analysisEffort, setAnalysisEffort] = useState('low')
  const [analysisBudget, setAnalysisBudget] = useState<number | null>(0.5)
  const [analysisTimeout, setAnalysisTimeout] = useState<number | null>(90)

  const [savingEmail, setSavingEmail] = useState(false)
  const [savingAlerts, setSavingAlerts] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<EmailTestResult | null>(null)

  const query = useQuery({
    queryKey: ['serverEmail'],
    queryFn: getEmailStatus,
    enabled: active,
  })
  const data = query.data

  useEffect(() => {
    if (!data) return
    const email = data.email
    const alerts = data.alerts
    setEnabled(email.enabled)
    setDryRun(email.dry_run)
    setHost(email.host || '')
    setPort(email.port || 465)
    setEncryption(encryptionOf(email))
    setUsername(email.username || '')
    setPassword('')
    setFrom(email.from || '')
    setTo((email.to || []).join('\n'))
    setSubjectPrefix(email.subject_prefix || '')
    setFollowup(Boolean(email.send_analysis_followup))
    setAlertsEnabled(alerts.enabled)
    setIgnoreServices((alerts.ignore_services || []).join('\n'))
    setCooldownSec(alerts.cooldown_sec)
    setMaxAlerts(alerts.max_alerts_per_hour)
    setLogLines(alerts.log_lines)
    setLogMaxBytes(alerts.log_max_bytes)
    setRetentionDays(alerts.retention_days)
    setAnalysisEnabled(alerts.analysis.enabled)
    setAnalysisModel(alerts.analysis.model || '')
    setAnalysisEffort(alerts.analysis.effort || '')
    setAnalysisBudget(alerts.analysis.max_budget_usd)
    setAnalysisTimeout(alerts.analysis.timeout_sec)
  }, [data])

  const emailPayload = () => ({
    enabled,
    dry_run: dryRun,
    host: host.trim(),
    port: Number(port || 465),
    use_ssl: encryption === 'ssl',
    use_starttls: encryption === 'starttls',
    username: username.trim(),
    ...(password.trim() ? { password } : {}),
    from: from.trim(),
    to: to
      .split(/[\n,;]+/)
      .map((item) => item.trim())
      .filter(Boolean),
    subject_prefix: subjectPrefix.trim(),
    send_analysis_followup: followup,
  })

  const saveSmtp = async () => {
    setSavingEmail(true)
    try {
      await saveEmail(emailPayload())
      setPassword('')
      setTestResult(null)
      message.success(t('SMTP 邮件配置已保存'))
      await query.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingEmail(false)
    }
  }

  const runTest = async () => {
    setTesting(true)
    try {
      const result = await testEmail(emailPayload())
      setTestResult(result)
      if (result.error) message.error(t('测试邮件失败：{{error}}', { error: result.error }))
      else if (result.dry_run) message.success(t('测试模式：已写入 log/notifications'))
      else message.success(t('测试邮件已发送'))
    } catch (error) {
      const text = error instanceof Error ? error.message : t('测试失败')
      setTestResult({ sent: false, dry_run: false, error: text })
      message.error(text)
    } finally {
      setTesting(false)
    }
  }

  const saveAlertPolicy = async () => {
    setSavingAlerts(true)
    try {
      await saveAlerts({
        enabled: alertsEnabled,
        ignore_services: ignoreServices
          .split(/[\n,;]+/)
          .map((item) => item.trim())
          .filter(Boolean),
        cooldown_sec: Number(cooldownSec ?? 900),
        max_alerts_per_hour: Number(maxAlerts ?? 10),
        log_lines: Number(logLines ?? 30),
        log_max_bytes: Number(logMaxBytes ?? 65536),
        retention_days: Number(retentionDays ?? 90),
        send_analysis_followup: followup,
        analysis: {
          enabled: analysisEnabled,
          model: analysisModel.trim(),
          effort: analysisEffort,
          max_budget_usd: Number(analysisBudget ?? 0.5),
          timeout_sec: Number(analysisTimeout ?? 90),
        },
      })
      message.success(t('告警策略已保存'))
      await query.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingAlerts(false)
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
        message={t('读取邮件配置失败')}
        description={query.error instanceof Error ? query.error.message : t('请检查后端服务')}
        action={<Button onClick={() => void query.refetch()}>{t('重试')}</Button>}
      />
    )
  }

  const email = data?.email
  const alerts = data?.alerts
  const passwordReady = Boolean(email?.password_configured || email?.env_override)

  return (
    <div className="ss-panel">
      {email?.env_override && (
        <Alert
          type="warning"
          showIcon
          message={t('检测到环境变量覆盖')}
          description={t('当前使用 DRAGON_SMTP_PASSWORD 环境变量，页面保存的密码不会生效。')}
          style={{ marginBottom: 12 }}
        />
      )}
      {data?.config_error && (
        <Alert type="error" showIcon message={t('配置文件读取失败：{{error}}', { error: data.config_error })} />
      )}

      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <Mail size={14} /> {t('邮件通道')}
          </span>
          <div className="ss-card-value">
            {email?.enabled ? <Tag color="green">{t('已启用')}</Tag> : <Tag>{t('未启用')}</Tag>}
            {email?.configured ? <Tag color="blue">{t('配置完整')}</Tag> : <Tag color="orange">{t('待配置')}</Tag>}
            {email?.dry_run ? <Tag>{t('测试模式')}</Tag> : <Tag color="gold">{t('真实发送')}</Tag>}
          </div>
          <span className="ss-card-hint">
            {email?.host ? `${email.host}:${email.port}` : t('未配置 SMTP 主机')}
            {' · '}
            {passwordReady ? t('密码已保存') : t('密码未保存')}
            {email?.recipient_count ? ` · ${t('{{count}} 个收件人', { count: email.recipient_count })}` : ''}
          </span>
          {email?.error && <span className="ss-card-hint">{email.error}</span>}
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <BellRing size={14} /> {t('告警策略')}
          </span>
          <div className="ss-card-value">
            {alerts?.enabled ? <Tag color="green">{t('监管告警已开启')}</Tag> : <Tag>{t('监管告警已关闭')}</Tag>}
          </div>
          <span className="ss-card-hint">
            {t('冷却 {{cooldown}}s · 每小时最多 {{max}} 封', {
              cooldown: alerts?.cooldown_sec ?? 0,
              max: alerts?.max_alerts_per_hour ?? 0,
            })}
          </span>
          <span className="ss-card-hint">
            {t('忽略服务：{{services}}', {
              services: (alerts?.ignore_services || []).join(', ') || t('无'),
            })}
          </span>
        </div>

        <div className="ss-card">
          <span className="ss-card-label">{t('发件人 / 收件人')}</span>
          <span className="ss-card-hint">{t('发件人：{{value}}', { value: email?.from || '—' })}</span>
          <span className="ss-card-hint">
            {t('收件人：{{value}}', { value: (email?.to || []).join(', ') || '—' })}
          </span>
        </div>
      </div>

      <Divider titlePlacement="start" plain>
        {t('SMTP 邮件通道')}
      </Divider>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={20}>
          <Form.Item label={t('启用邮件通知')} style={{ marginBottom: 8 }}>
            <Switch checked={enabled} onChange={setEnabled} />
          </Form.Item>
          <Form.Item label={t('测试模式（dry-run）')} style={{ marginBottom: 8 }}>
            <Switch checked={dryRun} onChange={setDryRun} />
          </Form.Item>
        </Space>
        <Form.Item label={t('SMTP 主机')} required>
          <Input
            value={host}
            autoComplete="off"
            placeholder="smtp.example.com"
            onChange={(event) => setHost(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('端口')} required>
            <InputNumber
              min={1}
              max={65535}
              value={port}
              onChange={(value) => setPort(value)}
            />
          </Form.Item>
          <Form.Item label={t('传输加密')}>
            <Select
              value={encryption}
              style={{ width: 200 }}
              options={[
                { value: 'ssl', label: t('SSL/TLS（如 465）') },
                { value: 'starttls', label: t('STARTTLS（如 587）') },
                { value: 'none', label: t('不加密') },
              ]}
              onChange={(value) => setEncryption(value)}
            />
          </Form.Item>
        </Space>
        <Form.Item label={t('SMTP 用户名')}>
          <Input
            value={username}
            autoComplete="off"
            placeholder={t('通常为发件邮箱')}
            onChange={(event) => setUsername(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('SMTP 密码 / 授权码')}>
          <Input.Password
            value={password}
            autoComplete="new-password"
            placeholder={passwordReady ? t('已配置，留空则不修改') : t('请输入 SMTP 密码或授权码')}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('发件人')} required>
          <Input
            value={from}
            autoComplete="off"
            placeholder="me@example.com"
            onChange={(event) => setFrom(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('收件人（逗号或换行分隔）')} required>
          <Input.TextArea
            rows={2}
            value={to}
            placeholder={'a@example.com\nb@example.com'}
            onChange={(event) => setTo(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('主题前缀')}>
          <Input
            value={subjectPrefix}
            autoComplete="off"
            placeholder="[DragonServer]"
            onChange={(event) => setSubjectPrefix(event.target.value)}
          />
        </Form.Item>
        <Space wrap>
          <Button
            type="primary"
            icon={<Save size={15} />}
            loading={savingEmail}
            onClick={() => void saveSmtp()}
          >
            {t('保存 SMTP 配置')}
          </Button>
          <Button icon={<Send size={15} />} loading={testing} onClick={() => void runTest()}>
            {t('发送测试邮件')}
          </Button>
          <Button icon={<RefreshCw size={15} />} onClick={() => void query.refetch()}>
            {t('刷新')}
          </Button>
        </Space>
      </Form>

      {testResult && (
        <Alert
          style={{ marginTop: 12 }}
          showIcon
          type={testResult.error ? 'error' : 'success'}
          message={
            testResult.error
              ? t('测试失败：{{error}}', { error: testResult.error })
              : testResult.dry_run
                ? t('测试模式：已写入 {{path}}', { path: testResult.path || 'log/notifications' })
                : t('测试邮件已发送')
          }
        />
      )}

      <Alert
        type="info"
        showIcon
        style={{ marginTop: 12 }}
        message={t('SMTP 密码只保存在服务器本机 config/task_manager.py，页面和接口都不会回显；8804 监管告警与计划任务共用这份配置。')}
      />

      <Divider titlePlacement="start" plain>
        {t('告警与 AI 分析策略')}
      </Divider>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={20}>
          <Form.Item label={t('监管告警总开关')} style={{ marginBottom: 8 }}>
            <Switch checked={alertsEnabled} onChange={setAlertsEnabled} />
          </Form.Item>
          <Form.Item label={t('AI 故障分析')} style={{ marginBottom: 8 }}>
            <Switch checked={analysisEnabled} onChange={setAnalysisEnabled} />
          </Form.Item>
          <Form.Item label={t('发送 AI 分析跟进邮件')} style={{ marginBottom: 8 }}>
            <Switch checked={followup} onChange={setFollowup} />
          </Form.Item>
        </Space>
        <Form.Item label={t('忽略告警的服务（每行一个或逗号分隔）')}>
          <Input.TextArea
            rows={2}
            value={ignoreServices}
            placeholder="SillyTavern"
            onChange={(event) => setIgnoreServices(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('告警冷却（秒）')}>
            <InputNumber min={0} max={86400} value={cooldownSec} onChange={setCooldownSec} />
          </Form.Item>
          <Form.Item label={t('每小时最多告警数')}>
            <InputNumber min={1} max={1000} value={maxAlerts} onChange={setMaxAlerts} />
          </Form.Item>
          <Form.Item label={t('数据保留天数')}>
            <InputNumber min={1} max={3650} value={retentionDays} onChange={setRetentionDays} />
          </Form.Item>
          <Form.Item label={t('日志行数')}>
            <InputNumber min={1} max={500} value={logLines} onChange={setLogLines} />
          </Form.Item>
          <Form.Item label={t('日志最大字节')}>
            <InputNumber
              min={1024}
              max={10000000}
              step={1024}
              value={logMaxBytes}
              onChange={setLogMaxBytes}
            />
          </Form.Item>
        </Space>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('AI 分析模型')}>
            <Input
              value={analysisModel}
              style={{ width: 180 }}
              placeholder="haiku"
              onChange={(event) => setAnalysisModel(event.target.value)}
            />
          </Form.Item>
          <Form.Item label={t('AI 推理深度')}>
            <Select
              value={analysisEffort}
              style={{ width: 160 }}
              options={effortOptions}
              onChange={setAnalysisEffort}
            />
          </Form.Item>
          <Form.Item label={t('AI 预算上限（USD）')}>
            <InputNumber
              min={0}
              max={100}
              step={0.1}
              value={analysisBudget}
              onChange={setAnalysisBudget}
            />
          </Form.Item>
          <Form.Item label={t('AI 分析超时（秒）')}>
            <InputNumber
              min={5}
              max={3600}
              value={analysisTimeout}
              onChange={setAnalysisTimeout}
            />
          </Form.Item>
        </Space>
        <Button
          type="primary"
          icon={<Save size={15} />}
          loading={savingAlerts}
          onClick={() => void saveAlertPolicy()}
        >
          {t('保存告警策略')}
        </Button>
      </Form>
    </div>
  )
}
