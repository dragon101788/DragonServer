import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Input,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
} from 'antd'
import { Copy, ExternalLink, FolderOpen, Globe, Save } from 'lucide-react'
import { siteApi, type SiteUpdate } from '../../api/site'

export default function SiteSettingsPanel({
  username,
  admin = false,
  currentPath,
  prefillSource,
  onSaved,
}: {
  username: string
  admin?: boolean
  currentPath?: string
  prefillSource?: string | null
  onSaved?: () => void
}) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['site', admin ? 'admin' : 'mine', username],
    queryFn: () => (admin ? siteApi.getAdmin(username) : siteApi.getMine()),
    enabled: Boolean(username),
  })

  const [enabled, setEnabled] = useState(false)
  const [source, setSource] = useState('/')
  const [entry, setEntry] = useState('index.html')
  const [spaFallback, setSpaFallback] = useState(false)
  const [visibility, setVisibility] = useState<'public' | 'password'>('public')
  const [password, setPassword] = useState('')
  const [slug, setSlug] = useState('')
  const [saving, setSaving] = useState(false)

  const data = query.data
  useEffect(() => {
    if (!data) return
    setEnabled(data.enabled)
    setSource(data.source || '/')
    setEntry(data.entry || 'index.html')
    setSpaFallback(data.spa_fallback)
    setVisibility(data.visibility)
    setSlug(data.slug)
    setPassword('')
  }, [data])

  useEffect(() => {
    if (!prefillSource) return
    setSource(prefillSource)
    setEnabled(true)
  }, [prefillSource])

  const save = async () => {
    if (!source.trim()) {
      message.error(t('请填写站点目录'))
      return
    }
    if (visibility === 'password' && !data?.has_password && !password) {
      message.error(t('密码访问需要设置密码'))
      return
    }
    setSaving(true)
    try {
      const body: SiteUpdate = {
        enabled,
        source: source.trim(),
        entry: entry.trim() || 'index.html',
        spa_fallback: spaFallback,
        visibility,
      }
      if (password) body.password = password
      if (admin && slug.trim()) body.slug = slug.trim()
      const updated = admin
        ? await siteApi.updateAdmin(username, body)
        : await siteApi.updateMine(body)
      queryClient.setQueryData(['site', admin ? 'admin' : 'mine', username], updated)
      setPassword('')
      message.success(t('站点设置已保存'))
      onSaved?.()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存站点设置失败'))
    } finally {
      setSaving(false)
    }
  }

  const copyUrl = async () => {
    if (!data?.url) return
    try {
      await navigator.clipboard.writeText(data.url)
      message.success(t('站点地址已复制'))
    } catch {
      message.warning(t('复制失败，请手动复制地址'))
    }
  }

  if (query.isLoading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}>
        <Spin />
      </div>
    )
  }
  if (query.isError || !data) {
    return (
      <Alert
        type="error"
        showIcon
        message={t('读取站点设置失败')}
        description={String(query.error || '')}
      />
    )
  }

  return (
    <div className="dragon-site-settings">
      <Space size={6} wrap style={{ marginBottom: 12 }}>
        <Globe size={16} />
        <Typography.Text strong>{t('个人网站')}</Typography.Text>
        {data.enabled ? <Tag color="green">{t('已启用')}</Tag> : <Tag>{t('未启用')}</Tag>}
        {data.ready ? <Tag color="blue">{t('可访问')}</Tag> : <Tag color="orange">{t('未就绪')}</Tag>}
        {data.visibility === 'password' && data.has_password && <Tag color="gold">{t('密码访问')}</Tag>}
      </Space>

      {!data.ready && data.reason && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('站点还未就绪')}
          description={data.reason}
        />
      )}

      <div className="dragon-site-url">
        <Typography.Text type="secondary">{t('访问地址')}</Typography.Text>
        <div className="dragon-site-url-row">
          <Typography.Text copyable={false} code>
            {data.url || t('尚未配置站点域名')}
          </Typography.Text>
          <Space size={4}>
            <Button size="small" type="text" icon={<Copy size={14} />} onClick={() => void copyUrl()} disabled={!data.url}>
              {t('复制')}
            </Button>
            <Button
              size="small"
              type="text"
              icon={<ExternalLink size={14} />}
              disabled={!data.url || !data.ready}
              onClick={() => window.open(data.url, '_blank', 'noopener')}
            >
              {t('打开')}
            </Button>
          </Space>
        </div>
      </div>

      <Divider style={{ margin: '14px 0' }} />

      <div className="dragon-site-field">
        <span>{t('站点目录')}</span>
        <Input
          value={source}
          onChange={(event) => setSource(event.target.value)}
          placeholder="/网站"
          prefix={<FolderOpen size={14} />}
        />
        {currentPath && (
          <Button size="small" type="link" onClick={() => setSource(currentPath)}>
            {t('使用当前目录：{{path}}', { path: currentPath })}
          </Button>
        )}
      </div>

      {source.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') === '' && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('站点目录是用户根目录：根目录下的所有文件都会按站点暴露（隐藏文件除外）。')}
        />
      )}

      <div className="dragon-site-field">
        <span>{t('入口文件')}</span>
        <Input
          value={entry}
          onChange={(event) => setEntry(event.target.value)}
          placeholder="index.html"
        />
      </div>

      {admin && (
        <div className="dragon-site-field">
          <span>{t('域名前缀')}</span>
          <Input
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            placeholder={data.slug}
            addonAfter={`.${data.host.includes('.') ? data.host.split('.').slice(1).join('.') : ''}`}
          />
        </div>
      )}

      <div className="dragon-site-field dragon-site-field-inline">
        <span>{t('启用站点')}</span>
        <Switch checked={enabled} onChange={setEnabled} />
      </div>

      <div className="dragon-site-field dragon-site-field-inline">
        <span>{t('单页应用回退')}</span>
        <Switch checked={spaFallback} onChange={setSpaFallback} />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('未知路径返回入口文件，适合前端路由')}
        </Typography.Text>
      </div>

      <div className="dragon-site-field">
        <span>{t('访问方式')}</span>
        <Select
          value={visibility}
          onChange={(value) => setVisibility(value)}
          options={[
            { value: 'public', label: t('公开访问') },
            { value: 'password', label: t('密码访问') },
          ]}
        />
      </div>

      {visibility === 'password' && (
        <div className="dragon-site-field">
          <span>{t('访问密码')}</span>
          <Input.Password
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={data.has_password ? t('留空保持不变') : t('设置访问密码')}
            autoComplete="new-password"
          />
        </div>
      )}

      <Alert
        type="info"
        showIcon
        style={{ margin: '12px 0' }}
        message={t('站点只托管静态文件（HTML/CSS/JS/WASM），不会执行服务端代码。')}
        description={t('站点与主站是不同域名，无法读取主站登录态。子域名的 DNS 记录需要管理员一次性配置。')}
      />

      <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
        {t('保存站点设置')}
      </Button>
    </div>
  )
}
