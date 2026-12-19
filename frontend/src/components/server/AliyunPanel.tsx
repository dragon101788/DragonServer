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
  Typography,
} from 'antd'
import { Cloud, KeyRound, PlayCircle, RefreshCw, Save } from 'lucide-react'
import {
  checkSslRenewal,
  getAliyunStatus,
  getDnsRecords,
  saveAliyun,
  testAliyun,
  type AliyunDdnsRecord,
  type AliyunTestResult,
} from '../../api/server'

function formatTime(value: unknown): string {
  if (!value) return '—'
  if (typeof value === 'number') {
    const millis = value < 1e12 ? value * 1000 : value
    const date = new Date(millis)
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
  }
  if (typeof value === 'string') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
  }
  return String(value)
}

export default function AliyunPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const regionOptions = [
    { value: 'cn-hangzhou', label: t('cn-hangzhou（杭州）') },
    { value: 'cn-shanghai', label: t('cn-shanghai（上海）') },
    { value: 'cn-beijing', label: t('cn-beijing（北京）') },
    { value: 'cn-shenzhen', label: t('cn-shenzhen（深圳）') },
  ]
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretKey, setSecretKey] = useState('')
  const [regionId, setRegionId] = useState('cn-hangzhou')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [checking, setChecking] = useState(false)
  const [testResult, setTestResult] = useState<AliyunTestResult | null>(null)
  const [acmeEmail, setAcmeEmail] = useState('')
  const [renewDays, setRenewDays] = useState<number | null>(30)
  const [keyType, setKeyType] = useState('RSA2048')
  const [notifySuccess, setNotifySuccess] = useState(true)
  const [notifyFailure, setNotifyFailure] = useState(true)
  const [ddnsEnabled, setDdnsEnabled] = useState(true)
  const [ddnsRecords, setDdnsRecords] = useState<AliyunDdnsRecord[]>([])
  const [ipProviders, setIpProviders] = useState('')
  const [httpTimeout, setHttpTimeout] = useState<number | null>(8)
  const [ddnsNotifyChange, setDdnsNotifyChange] = useState(true)
  const [ddnsNotifyFailure, setDdnsNotifyFailure] = useState(true)
  const [ddnsFailureInterval, setDdnsFailureInterval] = useState<number | null>(21600)

  const statusQuery = useQuery({
    queryKey: ['serverAliyun'],
    queryFn: getAliyunStatus,
    enabled: active,
  })
  const data = statusQuery.data
  const ssl = data?.ssl
  const cert = ssl?.cert
  const daysLeft = typeof cert?.days_left === 'number' ? cert.days_left : null

  useEffect(() => {
    if (!data) return
    setAccessKeyId(data.access_key_id || '')
    setRegionId(data.region_id || 'cn-hangzhou')
    setSecretKey('')
    const renewal = data.renewal
    if (renewal) {
      setAcmeEmail(renewal.acme_email || '')
      setRenewDays(renewal.renew_days ?? 30)
      setKeyType(renewal.key_type || 'RSA2048')
      setNotifySuccess(Boolean(renewal.notify_on_success))
      setNotifyFailure(Boolean(renewal.notify_on_failure))
    }
    const ddns = data.ddns
    if (ddns) {
      setDdnsEnabled(Boolean(ddns.enabled))
      setDdnsRecords(ddns.records || [])
      setIpProviders((ddns.ip_providers || []).join('\n'))
      setHttpTimeout(ddns.http_timeout_sec ?? 8)
      setDdnsNotifyChange(Boolean(ddns.notify_on_change))
      setDdnsNotifyFailure(Boolean(ddns.notify_on_failure))
      setDdnsFailureInterval(ddns.failure_notify_interval_sec ?? 21600)
    }
  }, [data])

  const dnsQuery = useQuery({
    queryKey: ['serverDns'],
    queryFn: getDnsRecords,
    enabled: active && Boolean(data?.configured),
    retry: false,
    staleTime: 60_000,
  })

  const save = async () => {
    if (!accessKeyId.trim()) {
      message.error(t('请填写 AccessKey ID'))
      return
    }
    setSaving(true)
    try {
      await saveAliyun({
        access_key_id: accessKeyId.trim(),
        region_id: regionId,
        ...(secretKey.trim() ? { secret_key: secretKey.trim() } : {}),
        acme_email: acmeEmail.trim(),
        renew_days: Number(renewDays ?? 30),
        key_type: keyType,
        notify_on_success: notifySuccess,
        notify_on_failure: notifyFailure,
        ddns: {
          enabled: ddnsEnabled,
          records: ddnsRecords.map((item) => ({
            rr: (item.rr || '@').trim() || '@',
            type: item.type || 'A',
            ttl: Number(item.ttl || 600),
            line: (item.line || 'default').trim() || 'default',
          })),
          ip_providers: ipProviders
            .split(/[\n,;]+/)
            .map((item) => item.trim())
            .filter(Boolean),
          http_timeout_sec: Number(httpTimeout ?? 8),
          notify_on_change: ddnsNotifyChange,
          notify_on_failure: ddnsNotifyFailure,
          failure_notify_interval_sec: Number(ddnsFailureInterval ?? 21600),
        },
      })
      setSecretKey('')
      setTestResult(null)
      message.success(t('阿里云配置已保存'))
      await statusQuery.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    if (!accessKeyId.trim()) {
      message.error(t('请先填写 AccessKey ID'))
      return
    }
    setTesting(true)
    try {
      const result = await testAliyun({
        access_key_id: accessKeyId.trim(),
        ...(secretKey.trim() ? { secret_key: secretKey.trim() } : {}),
      })
      setTestResult(result)
      if (result.ok) message.success(result.message)
      else message.error(result.message)
    } catch (error) {
      const text = error instanceof Error ? error.message : t('测试失败')
      setTestResult({ ok: false, message: text })
      message.error(text)
    } finally {
      setTesting(false)
    }
  }

  const runSslCheck = async () => {
    setChecking(true)
    try {
      const result = await checkSslRenewal()
      if (result.started) {
        message.success(t('已开始检查证书续期，稍后刷新可查看结果'))
        window.setTimeout(() => void statusQuery.refetch(), 2500)
      } else {
        message.info(t('续期任务正在运行或当前无需检查'))
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('无法启动续期检查'))
    } finally {
      setChecking(false)
    }
  }

  if (statusQuery.isLoading) {
    return (
      <div className="ss-center">
        <Spin />
      </div>
    )
  }

  if (statusQuery.isError) {
    return (
      <Alert
        type="error"
        showIcon
        message={t('读取服务器配置失败')}
        description={statusQuery.error instanceof Error ? statusQuery.error.message : t('请检查后端服务')}
        action={<Button onClick={() => void statusQuery.refetch()}>{t('重试')}</Button>}
      />
    )
  }

  return (
    <div className="ss-panel">
      {data?.env_override && (
        <Alert
          type="warning"
          showIcon
          message={t('检测到环境变量覆盖')}
          description={t('当前使用 ALICLOUD_ACCESS_KEY / ALICLOUD_SECRET_KEY 环境变量，页面保存的值不会生效。')}
        />
      )}
      {data?.error && <Alert type="error" showIcon message={t('配置文件读取失败：{{error}}', { error: data.error })} />}

      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <KeyRound size={14} /> {t('阿里云密钥')}
          </span>
          <div className="ss-card-value">
            {data?.configured ? <Tag color="green">{t('已配置')}</Tag> : <Tag color="orange">{t('未配置')}</Tag>}
            {data?.access_key_id && <code>{data.access_key_id}</code>}
          </div>
          <span className="ss-card-hint">
            {data?.secret_configured ? t('Secret 已保存（不会回显）') : t('尚未保存 Secret')}
            {data?.env_override ? ` · ${t('环境变量优先')}` : ''}
          </span>
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <Cloud size={14} /> {t('SSL 证书')}
          </span>
          <div className="ss-card-value">
            {daysLeft === null ? (
              <Tag>{t('未读取')}</Tag>
            ) : (
              <Tag color={daysLeft <= 14 ? 'red' : daysLeft <= 30 ? 'orange' : 'green'}>
                {t('剩余 {{count}} 天', { count: daysLeft })}
              </Tag>
            )}
          </div>
          <span className="ss-card-hint">
            {cert?.not_after
              ? t('到期：{{time}}', { time: formatTime(cert.not_after) })
              : t('未找到证书文件')}
            {ssl?.source === 'local' ? ` · ${t('本地读取')}` : ''}
          </span>
          {cert?.domains?.length ? (
            <span className="ss-card-hint">{t('覆盖：{{domains}}', { domains: cert.domains.join(', ') })}</span>
          ) : null}
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <RefreshCw size={14} /> {t('续期任务')}
          </span>
          <div className="ss-card-value">
            {ssl?.scheduled ? <Tag color="blue">{t('已调度')}</Tag> : <Tag>{t('未调度')}</Tag>}
            {ssl?.job_running ? <Tag color="processing">{t('运行中')}</Tag> : null}
          </div>
          <span className="ss-card-hint">{t('下次：{{time}}', { time: formatTime(ssl?.next_run) })}</span>
          <span className="ss-card-hint">
            {t('上次：{{time}}', { time: formatTime(ssl?.last_run) })}
            {ssl?.last_result ? ` · ${ssl.last_result}` : ''}
            {ssl?.last_message ? ` · ${ssl.last_message}` : ''}
          </span>
          <Button
            size="small"
            icon={<PlayCircle size={14} />}
            loading={checking}
            onClick={() => void runSslCheck()}
            style={{ marginTop: 8, alignSelf: 'flex-start' }}
          >
            {t('立即检查')}
          </Button>
        </div>
      </div>

      <Divider titlePlacement="start" plain>
        {t('阿里云 AccessKey')}
      </Divider>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Form.Item label="AccessKey ID" required>
          <Input
            value={accessKeyId}
            autoComplete="off"
            placeholder="LTAI..."
            onChange={(event) => setAccessKeyId(event.target.value)}
          />
        </Form.Item>
        <Form.Item label="AccessKey Secret">
          <Input.Password
            value={secretKey}
            autoComplete="new-password"
            placeholder={data?.secret_configured ? t('已配置，留空则不修改') : t('请输入 AccessKey Secret')}
            onChange={(event) => setSecretKey(event.target.value)}
          />
        </Form.Item>
        <Form.Item label="Region">
          <Select value={regionId} options={regionOptions} onChange={setRegionId} />
        </Form.Item>
        <Space wrap>
          <Button
            type="primary"
            icon={<Save size={15} />}
            loading={saving}
            onClick={() => void save()}
          >
            {t('保存')}
          </Button>
          <Button loading={testing} onClick={() => void test()}>
            {t('测试连接')}
          </Button>
          <Button onClick={() => void statusQuery.refetch()}>{t('刷新状态')}</Button>
        </Space>
      </Form>

      {testResult && (
        <Alert
          style={{ marginTop: 12 }}
          showIcon
          type={testResult.ok ? 'success' : 'error'}
          message={testResult.message}
        />
      )}

      <Divider titlePlacement="start" plain>
        {t('证书续期策略')}
      </Divider>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('ACME 通知邮箱')}>
            <Input
              value={acmeEmail}
              style={{ width: 240 }}
              autoComplete="off"
              placeholder="me@example.com"
              onChange={(event) => setAcmeEmail(event.target.value)}
            />
          </Form.Item>
          <Form.Item label={t('提前续期天数')}>
            <InputNumber min={1} max={365} value={renewDays} onChange={setRenewDays} />
          </Form.Item>
          <Form.Item label={t('密钥类型')}>
            <Select
              value={keyType}
              style={{ width: 150 }}
              options={[
                { value: 'RSA2048', label: 'RSA2048' },
                { value: 'RSA3072', label: 'RSA3072' },
                { value: 'RSA4096', label: 'RSA4096' },
                { value: 'EC256', label: 'EC256' },
                { value: 'EC384', label: 'EC384' },
              ]}
              onChange={setKeyType}
            />
          </Form.Item>
        </Space>
        <Space wrap size={20} style={{ marginBottom: 8 }}>
          <Form.Item label={t('续期成功发邮件')} style={{ marginBottom: 8 }}>
            <Switch checked={notifySuccess} onChange={setNotifySuccess} />
          </Form.Item>
          <Form.Item label={t('续期失败发邮件')} style={{ marginBottom: 8 }}>
            <Switch checked={notifyFailure} onChange={setNotifyFailure} />
          </Form.Item>
        </Space>
      </Form>

      <Divider titlePlacement="start" plain>
        {t('DDNS 动态解析')}
      </Divider>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={20}>
          <Form.Item label={t('启用 DDNS')} style={{ marginBottom: 8 }}>
            <Switch checked={ddnsEnabled} onChange={setDdnsEnabled} />
          </Form.Item>
          <Form.Item label={t('IP 变化时发邮件')} style={{ marginBottom: 8 }}>
            <Switch checked={ddnsNotifyChange} onChange={setDdnsNotifyChange} />
          </Form.Item>
          <Form.Item label={t('DDNS 失败发邮件')} style={{ marginBottom: 8 }}>
            <Switch checked={ddnsNotifyFailure} onChange={setDdnsNotifyFailure} />
          </Form.Item>
        </Space>
        <Form.Item label={t('解析记录')}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {ddnsRecords.map((record, index) => (
              <Space key={index} wrap size={8}>
                <Input
                  style={{ width: 140 }}
                  value={record.rr}
                  placeholder="@"
                  onChange={(event) => {
                    const next = [...ddnsRecords]
                    next[index] = { ...record, rr: event.target.value }
                    setDdnsRecords(next)
                  }}
                />
                <Select
                  style={{ width: 100 }}
                  value={record.type || 'A'}
                  options={[
                    { value: 'A', label: 'A' },
                    { value: 'AAAA', label: 'AAAA' },
                    { value: 'CNAME', label: 'CNAME' },
                    { value: 'TXT', label: 'TXT' },
                  ]}
                  onChange={(value) => {
                    const next = [...ddnsRecords]
                    next[index] = { ...record, type: value }
                    setDdnsRecords(next)
                  }}
                />
                <InputNumber
                  min={60}
                  max={86400}
                  value={record.ttl}
                  onChange={(value) => {
                    const next = [...ddnsRecords]
                    next[index] = { ...record, ttl: Number(value || 600) }
                    setDdnsRecords(next)
                  }}
                />
                <Input
                  style={{ width: 120 }}
                  value={record.line}
                  placeholder="default"
                  onChange={(event) => {
                    const next = [...ddnsRecords]
                    next[index] = { ...record, line: event.target.value }
                    setDdnsRecords(next)
                  }}
                />
                <Button
                  danger
                  type="text"
                  disabled={ddnsRecords.length <= 1}
                  onClick={() => setDdnsRecords(ddnsRecords.filter((_, i) => i !== index))}
                >
                  {t('删除')}
                </Button>
              </Space>
            ))}
            <Button
              size="small"
              onClick={() =>
                setDdnsRecords([
                  ...ddnsRecords,
                  { rr: '@', type: 'A', ttl: 600, line: 'default' },
                ])
              }
            >
              {t('添加记录')}
            </Button>
          </Space>
        </Form.Item>
        <Form.Item label={t('公网 IP 查询地址（每行一个，按顺序重试）')}>
          <Input.TextArea
            rows={3}
            value={ipProviders}
            placeholder={'https://ip.3322.net\nhttps://myip.ipip.net'}
            onChange={(event) => setIpProviders(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('查询超时（秒）')}>
            <InputNumber min={1} max={60} value={httpTimeout} onChange={setHttpTimeout} />
          </Form.Item>
          <Form.Item label={t('失败提醒间隔（秒）')}>
            <InputNumber
              min={60}
              max={604800}
              value={ddnsFailureInterval}
              onChange={setDdnsFailureInterval}
            />
          </Form.Item>
        </Space>
      </Form>

      <Alert
        type="info"
        showIcon
        style={{ marginTop: 12 }}
        message={t('AccessKey Secret 只保存在服务器本机 config/aliyun.py，页面和接口都不会回显；证书续期与 DDNS 计划任务共用这里的配置。')}
      />

      <Divider titlePlacement="start" plain>
        {t('DNS 记录')}
      </Divider>

      <div className="ss-dns-head">
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('泛解析 * 应指向根域或当前公网 IP；DDNS 未更新时这里能直接看出来。')}
        </Typography.Text>
        <Button
          size="small"
          icon={<RefreshCw size={14} />}
          loading={dnsQuery.isFetching}
          onClick={() => void dnsQuery.refetch()}
        >
          {t('刷新')}
        </Button>
      </div>

      {!data?.configured ? (
        <Alert type="warning" showIcon message={t('配置 AccessKey 后才能读取 DNS 记录。')} />
      ) : dnsQuery.isLoading ? (
        <div className="ss-center">
          <Spin size="small" />
        </div>
      ) : dnsQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message={t('读取 DNS 记录失败')}
          description={dnsQuery.error instanceof Error ? dnsQuery.error.message : ''}
        />
      ) : (
        <div className="ss-dns-list">
          {(dnsQuery.data?.records || []).map((record) => (
            <div className="ss-dns-row" key={`${record.rr}-${record.type}-${record.value}`}>
              <span className="ss-dns-rr">{record.rr || '@'}</span>
              <Tag>{record.type}</Tag>
              <code className="ss-dns-value">{record.value}</code>
              <span className="ss-dns-ttl">TTL {record.ttl ?? '—'}</span>
              <Tag color={record.status === 'ENABLE' ? 'green' : 'default'}>{record.status || '—'}</Tag>
            </div>
          ))}
          {!dnsQuery.data?.records?.length && (
            <Typography.Text type="secondary">{t('没有解析记录。')}</Typography.Text>
          )}
        </div>
      )}
    </div>
  )
}
