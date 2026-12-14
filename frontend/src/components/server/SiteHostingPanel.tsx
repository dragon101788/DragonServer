import { useEffect, useState } from 'react'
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
import { Globe, RefreshCw, Save } from 'lucide-react'
import { getSiteHosting, saveSiteHosting } from '../../api/server'

function splitList(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export default function SiteHostingPanel({ active = true }: { active?: boolean }) {
  const { message } = AntdApp.useApp()
  const [enabled, setEnabled] = useState(true)
  const [domain, setDomain] = useState('')
  const [testDomains, setTestDomains] = useState('')
  const [scheme, setScheme] = useState<'http' | 'https'>('https')
  const [publicPort, setPublicPort] = useState<number | null>(0)
  const [forceHttps, setForceHttps] = useState(true)
  const [defaultSource, setDefaultSource] = useState('/网站')
  const [allowRoot, setAllowRoot] = useState(false)
  const [reservedSubdomains, setReservedSubdomains] = useState('')
  const [cacheSeconds, setCacheSeconds] = useState<number | null>(300)
  const [maxSlugLength, setMaxSlugLength] = useState<number | null>(63)
  const [rootRedirect, setRootRedirect] = useState('/files/')
  const [saving, setSaving] = useState(false)

  const query = useQuery({
    queryKey: ['serverSiteHosting'],
    queryFn: getSiteHosting,
    enabled: active,
  })
  const data = query.data

  useEffect(() => {
    if (!data) return
    setEnabled(data.enabled)
    setDomain(data.domain || '')
    setTestDomains((data.test_domains || []).join('\n'))
    setScheme(data.public_scheme === 'http' ? 'http' : 'https')
    setPublicPort(data.public_port)
    setForceHttps(data.force_https)
    setDefaultSource(data.default_source || '/网站')
    setAllowRoot(data.allow_root)
    setReservedSubdomains((data.reserved_subdomains || []).join('\n'))
    setCacheSeconds(data.cache_asset_seconds)
    setMaxSlugLength(data.max_slug_length)
    setRootRedirect(data.root_redirect || '/files/')
  }, [data])

  const save = async () => {
    setSaving(true)
    try {
      await saveSiteHosting({
        enabled,
        domain: domain.trim().toLowerCase(),
        test_domains: splitList(testDomains),
        public_scheme: scheme,
        public_port: Number(publicPort ?? 0),
        force_https: forceHttps,
        default_source: defaultSource.trim(),
        allow_root: allowRoot,
        reserved_subdomains: splitList(reservedSubdomains),
        cache_asset_seconds: Number(cacheSeconds ?? 300),
        max_slug_length: Number(maxSlugLength ?? 63),
        root_redirect: rootRedirect.trim() || '/files/',
      })
      message.success('站点托管设置已保存')
      await query.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败')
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
        message="读取站点托管设置失败"
        description={query.error instanceof Error ? query.error.message : '请检查后端服务'}
        action={<Button onClick={() => void query.refetch()}>重试</Button>}
      />
    )
  }

  return (
    <div className="ss-panel">
      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <Globe size={14} /> 站点托管
          </span>
          <div className="ss-card-value">
            {data?.enabled ? <Tag color="green">已启用</Tag> : <Tag>未启用</Tag>}
            {domain ? <code>{domain}</code> : <Tag color="orange">未配置主域名</Tag>}
          </div>
          <span className="ss-card-hint">
            用户站点地址：&lt;用户名&gt;.{domain || '主域名'}
          </span>
          <span className="ss-card-hint">
            协议：{data?.public_scheme || 'https'}
            {data?.public_port ? ` · 端口 ${data.public_port}` : ''}
            {data?.force_https ? ' · 强制 HTTPS' : ''}
          </span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">默认站点</span>
          <span className="ss-card-hint">默认目录：{data?.default_source || '/网站'}</span>
          <span className="ss-card-hint">
            {data?.allow_root ? '允许用户根目录作为站点目录' : '禁止用户根目录直接作为站点目录'}
          </span>
          <span className="ss-card-hint">
            保留子域 {data?.reserved_subdomains?.length ?? 0} 个 · 子域上限{' '}
            {data?.max_slug_length ?? 63}
          </span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">静态资源缓存</span>
          <div className="ss-card-value">
            <Tag>{data?.cache_asset_seconds ?? 0} 秒</Tag>
          </div>
          <span className="ss-card-hint">测试域名：{(data?.test_domains || []).join('、') || '无'}</span>
        </div>
      </div>

      <Alert
        type="info"
        showIcon
        style={{ margin: '12px 0' }}
        message="这里修改的是站点托管的全局配置（config/site_hosting.py）；每个用户的具体站点目录与访问方式由管理员在用户管理或用户个人设置中配置。"
      />

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={20}>
          <Form.Item label="启用站点托管" style={{ marginBottom: 8 }}>
            <Switch checked={enabled} onChange={setEnabled} />
          </Form.Item>
          <Form.Item label="强制 HTTPS 跳转" style={{ marginBottom: 8 }}>
            <Switch checked={forceHttps} onChange={setForceHttps} />
          </Form.Item>
          <Form.Item label="允许以根目录作为站点目录" style={{ marginBottom: 8 }}>
            <Switch checked={allowRoot} onChange={setAllowRoot} />
          </Form.Item>
        </Space>
        <Form.Item label="主域名">
          <Input
            value={domain}
            autoComplete="off"
            placeholder="example.com"
            onChange={(event) => setDomain(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label="对外协议">
            <Select
              value={scheme}
              style={{ width: 140 }}
              options={[
                { value: 'https', label: 'https' },
                { value: 'http', label: 'http' },
              ]}
              onChange={(value) => setScheme(value)}
            />
          </Form.Item>
          <Form.Item label="对外端口（0 表示默认）">
            <InputNumber min={0} max={65535} value={publicPort} onChange={setPublicPort} />
          </Form.Item>
          <Form.Item label="默认站点目录">
            <Input
              value={defaultSource}
              style={{ width: 200 }}
              placeholder="/网站"
              onChange={(event) => setDefaultSource(event.target.value)}
            />
          </Form.Item>
        </Space>
        <Alert
          type={allowRoot ? 'warning' : 'info'}
          showIcon
          style={{ marginBottom: 12 }}
          message={
            allowRoot
              ? '允许根目录作为站点目录时，用户根目录下所有文件（隐藏文件除外）都会按静态站点暴露。'
              : '未开启根目录托管，用户必须指定一个子目录作为站点目录。'
          }
        />
        <Form.Item label="测试域名（每行一个或逗号分隔，仅本机/测试用）">
          <Input.TextArea
            rows={2}
            value={testDomains}
            placeholder="localhost"
            onChange={(event) => setTestDomains(event.target.value)}
          />
        </Form.Item>
        <Form.Item label="保留子域名（不允许用户占用，每行一个或逗号分隔）">
          <Input.TextArea
            rows={4}
            value={reservedSubdomains}
            placeholder={'api\nadmin\nwww'}
            onChange={(event) => setReservedSubdomains(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label="静态资源缓存（秒）">
            <InputNumber
              min={0}
              max={86400}
              value={cacheSeconds}
              onChange={setCacheSeconds}
            />
          </Form.Item>
          <Form.Item label="子域名长度上限">
            <InputNumber
              min={1}
              max={63}
              value={maxSlugLength}
              onChange={setMaxSlugLength}
            />
          </Form.Item>
        </Space>
        <Divider titlePlacement="start" plain>
          主站入口
        </Divider>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="访问主站根路径 / 时跳转到该地址（302 临时跳转）。可填写站内路径（如 /files/）或完整 http/https 地址（如 https://www.dragon101788.top:8900/）；留空恢复 /files/。"
        />
        <Form.Item label="主站根路径跳转目标">
          <Input
            value={rootRedirect}
            autoComplete="off"
            placeholder="/files/"
            onChange={(event) => setRootRedirect(event.target.value)}
          />
        </Form.Item>
        <Space wrap>
          <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
            保存站点托管设置
          </Button>
          <Button icon={<RefreshCw size={15} />} onClick={() => void query.refetch()}>
            刷新
          </Button>
        </Space>
      </Form>
    </div>
  )
}
