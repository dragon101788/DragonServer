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
import { Globe, RefreshCw, Save } from 'lucide-react'
import { getSiteHosting, saveSiteHosting } from '../../api/server'

function splitList(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export default function SiteHostingPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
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
      message.success(t('站点托管设置已保存'))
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
        message={t('读取站点托管设置失败')}
        description={query.error instanceof Error ? query.error.message : t('请检查后端服务')}
        action={<Button onClick={() => void query.refetch()}>{t('重试')}</Button>}
      />
    )
  }

  return (
    <div className="ss-panel">
      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <Globe size={14} /> {t('站点托管')}
          </span>
          <div className="ss-card-value">
            {data?.enabled ? <Tag color="green">{t('已启用')}</Tag> : <Tag>{t('未启用')}</Tag>}
            {domain ? <code>{domain}</code> : <Tag color="orange">{t('未配置主域名')}</Tag>}
          </div>
          <span className="ss-card-hint">
            {t('用户站点地址：{{value}}', { value: `<用户名>.${domain || t('主域名')}` })}
          </span>
          <span className="ss-card-hint">
            {t('协议：{{scheme}}', { scheme: data?.public_scheme || 'https' })}
            {data?.public_port ? ` · ${t('端口 {{port}}', { port: data.public_port })}` : ''}
            {data?.force_https ? ` · ${t('强制 HTTPS')}` : ''}
          </span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('默认站点')}</span>
          <span className="ss-card-hint">{t('默认目录：{{path}}', { path: data?.default_source || '/网站' })}</span>
          <span className="ss-card-hint">
            {data?.allow_root ? t('允许用户根目录作为站点目录') : t('禁止用户根目录直接作为站点目录')}
          </span>
          <span className="ss-card-hint">
            {t('保留子域 {{count}} 个 · 子域上限 {{max}}', {
              count: data?.reserved_subdomains?.length ?? 0,
              max: data?.max_slug_length ?? 63,
            })}
          </span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('静态资源缓存')}</span>
          <div className="ss-card-value">
            <Tag>{t('{{count}} 秒', { count: data?.cache_asset_seconds ?? 0 })}</Tag>
          </div>
          <span className="ss-card-hint">{t('测试域名：{{value}}', {
            value: (data?.test_domains || []).join(', ') || t('无'),
          })}</span>
        </div>
      </div>

      <Alert
        type="info"
        showIcon
        style={{ margin: '12px 0' }}
        message={t('这里修改的是站点托管的全局配置（config/site_hosting.py）；每个用户的具体站点目录与访问方式由管理员在用户管理或用户个人设置中配置。')}
      />

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={20}>
          <Form.Item label={t('启用站点托管')} style={{ marginBottom: 8 }}>
            <Switch checked={enabled} onChange={setEnabled} />
          </Form.Item>
          <Form.Item label={t('强制 HTTPS 跳转')} style={{ marginBottom: 8 }}>
            <Switch checked={forceHttps} onChange={setForceHttps} />
          </Form.Item>
          <Form.Item label={t('允许以根目录作为站点目录')} style={{ marginBottom: 8 }}>
            <Switch checked={allowRoot} onChange={setAllowRoot} />
          </Form.Item>
        </Space>
        <Form.Item label={t('主域名')}>
          <Input
            value={domain}
            autoComplete="off"
            placeholder="example.com"
            onChange={(event) => setDomain(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('对外协议')}>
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
          <Form.Item label={t('对外端口（0 表示默认）')}>
            <InputNumber min={0} max={65535} value={publicPort} onChange={setPublicPort} />
          </Form.Item>
          <Form.Item label={t('默认站点目录')}>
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
              ? t('允许根目录作为站点目录时，用户根目录下所有文件（隐藏文件除外）都会按静态站点暴露。')
              : t('未开启根目录托管，用户必须指定一个子目录作为站点目录。')
          }
        />
        <Form.Item label={t('测试域名（每行一个或逗号分隔，仅本机/测试用）')}>
          <Input.TextArea
            rows={2}
            value={testDomains}
            placeholder="localhost"
            onChange={(event) => setTestDomains(event.target.value)}
          />
        </Form.Item>
        <Form.Item label={t('保留子域名（不允许用户占用，每行一个或逗号分隔）')}>
          <Input.TextArea
            rows={4}
            value={reservedSubdomains}
            placeholder={'api\nadmin\nwww'}
            onChange={(event) => setReservedSubdomains(event.target.value)}
          />
        </Form.Item>
        <Space wrap size={16} style={{ width: '100%' }}>
          <Form.Item label={t('静态资源缓存（秒）')}>
            <InputNumber
              min={0}
              max={86400}
              value={cacheSeconds}
              onChange={setCacheSeconds}
            />
          </Form.Item>
          <Form.Item label={t('子域名长度上限')}>
            <InputNumber
              min={1}
              max={63}
              value={maxSlugLength}
              onChange={setMaxSlugLength}
            />
          </Form.Item>
        </Space>
        <Divider titlePlacement="start" plain>
          {t('主站入口')}
        </Divider>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('访问主站根路径 / 时跳转到该地址（302 临时跳转）。可填写站内路径（如 /files/）或完整 http/https 地址（如 https://www.dragon101788.top:8900/）；留空恢复 /files/。')}
        />
        <Form.Item label={t('主站根路径跳转目标')}>
          <Input
            value={rootRedirect}
            autoComplete="off"
            placeholder="/files/"
            onChange={(event) => setRootRedirect(event.target.value)}
          />
        </Form.Item>
        <Space wrap>
          <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
            {t('保存站点托管设置')}
          </Button>
          <Button icon={<RefreshCw size={15} />} onClick={() => void query.refetch()}>
            {t('刷新')}
          </Button>
        </Space>
      </Form>
    </div>
  )
}
