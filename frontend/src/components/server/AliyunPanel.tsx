import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Form,
  Input,
  Select,
  Space,
  Spin,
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
  type AliyunTestResult,
} from '../../api/server'

const REGION_OPTIONS = [
  { value: 'cn-hangzhou', label: 'cn-hangzhou（杭州）' },
  { value: 'cn-shanghai', label: 'cn-shanghai（上海）' },
  { value: 'cn-beijing', label: 'cn-beijing（北京）' },
  { value: 'cn-shenzhen', label: 'cn-shenzhen（深圳）' },
]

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
  const { message } = AntdApp.useApp()
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretKey, setSecretKey] = useState('')
  const [regionId, setRegionId] = useState('cn-hangzhou')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [checking, setChecking] = useState(false)
  const [testResult, setTestResult] = useState<AliyunTestResult | null>(null)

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
      message.error('请填写 AccessKey ID')
      return
    }
    setSaving(true)
    try {
      await saveAliyun({
        access_key_id: accessKeyId.trim(),
        region_id: regionId,
        ...(secretKey.trim() ? { secret_key: secretKey.trim() } : {}),
      })
      setSecretKey('')
      setTestResult(null)
      message.success('阿里云配置已保存')
      await statusQuery.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    if (!accessKeyId.trim()) {
      message.error('请先填写 AccessKey ID')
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
      const text = error instanceof Error ? error.message : '测试失败'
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
        message.success('已开始检查证书续期，稍后刷新可查看结果')
        window.setTimeout(() => void statusQuery.refetch(), 2500)
      } else {
        message.info('续期任务正在运行或当前无需检查')
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : '无法启动续期检查')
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
        message="读取服务器配置失败"
        description={statusQuery.error instanceof Error ? statusQuery.error.message : '请检查后端服务'}
        action={<Button onClick={() => void statusQuery.refetch()}>重试</Button>}
      />
    )
  }

  return (
    <div className="ss-panel">
      {data?.env_override && (
        <Alert
          type="warning"
          showIcon
          message="检测到环境变量覆盖"
          description="当前使用 ALICLOUD_ACCESS_KEY / ALICLOUD_SECRET_KEY 环境变量，页面保存的值不会生效。"
        />
      )}
      {data?.error && <Alert type="error" showIcon message={`配置文件读取失败：${data.error}`} />}

      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <KeyRound size={14} /> 阿里云密钥
          </span>
          <div className="ss-card-value">
            {data?.configured ? <Tag color="green">已配置</Tag> : <Tag color="orange">未配置</Tag>}
            {data?.access_key_id && <code>{data.access_key_id}</code>}
          </div>
          <span className="ss-card-hint">
            {data?.secret_configured ? 'Secret 已保存（不会回显）' : '尚未保存 Secret'}
            {data?.env_override ? ' · 环境变量优先' : ''}
          </span>
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <Cloud size={14} /> SSL 证书
          </span>
          <div className="ss-card-value">
            {daysLeft === null ? (
              <Tag>未读取</Tag>
            ) : (
              <Tag color={daysLeft <= 14 ? 'red' : daysLeft <= 30 ? 'orange' : 'green'}>
                剩余 {daysLeft} 天
              </Tag>
            )}
          </div>
          <span className="ss-card-hint">
            {cert?.not_after ? `到期：${formatTime(cert.not_after)}` : '未找到证书文件'}
            {ssl?.source === 'local' ? ' · 本地读取' : ''}
          </span>
          {cert?.domains?.length ? (
            <span className="ss-card-hint">覆盖：{cert.domains.join('、')}</span>
          ) : null}
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <RefreshCw size={14} /> 续期任务
          </span>
          <div className="ss-card-value">
            {ssl?.scheduled ? <Tag color="blue">已调度</Tag> : <Tag>未调度</Tag>}
            {ssl?.job_running ? <Tag color="processing">运行中</Tag> : null}
          </div>
          <span className="ss-card-hint">下次：{formatTime(ssl?.next_run)}</span>
          <span className="ss-card-hint">
            上次：{formatTime(ssl?.last_run)}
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
            立即检查
          </Button>
        </div>
      </div>

      <Divider titlePlacement="start" plain>
        阿里云 AccessKey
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
            placeholder={data?.secret_configured ? '已配置，留空则不修改' : '请输入 AccessKey Secret'}
            onChange={(event) => setSecretKey(event.target.value)}
          />
        </Form.Item>
        <Form.Item label="Region">
          <Select value={regionId} options={REGION_OPTIONS} onChange={setRegionId} />
        </Form.Item>
        <Space wrap>
          <Button
            type="primary"
            icon={<Save size={15} />}
            loading={saving}
            onClick={() => void save()}
          >
            保存
          </Button>
          <Button loading={testing} onClick={() => void test()}>
            测试连接
          </Button>
          <Button onClick={() => void statusQuery.refetch()}>刷新状态</Button>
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

      <Alert
        type="info"
        showIcon
        style={{ marginTop: 12 }}
        message="Secret 只保存在服务器本机 config/aliyun.py，页面和接口都不会回显。"
      />

      <Divider titlePlacement="start" plain>
        DNS 记录
      </Divider>

      <div className="ss-dns-head">
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          泛解析 * 应指向根域或当前公网 IP；DDNS 未更新时这里能直接看出来。
        </Typography.Text>
        <Button
          size="small"
          icon={<RefreshCw size={14} />}
          loading={dnsQuery.isFetching}
          onClick={() => void dnsQuery.refetch()}
        >
          刷新
        </Button>
      </div>

      {!data?.configured ? (
        <Alert type="warning" showIcon message="配置 AccessKey 后才能读取 DNS 记录。" />
      ) : dnsQuery.isLoading ? (
        <div className="ss-center">
          <Spin size="small" />
        </div>
      ) : dnsQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message="读取 DNS 记录失败"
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
            <Typography.Text type="secondary">没有解析记录。</Typography.Text>
          )}
        </div>
      )}
    </div>
  )
}
