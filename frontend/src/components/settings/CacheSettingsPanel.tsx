import { useCallback, useEffect, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Divider,
  Popconfirm,
  Progress,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd'
import { RefreshCw, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  CACHE_LIMIT_OPTIONS,
  clearAllLocalCaches,
  getLocalCacheUsage,
  updateCachePreferences,
  useCachePreferences,
  type LocalCacheUsage,
} from '../../cache/cacheControl'
import { formatBytes } from '../../utils/format'

const EMPTY_USAGE: LocalCacheUsage = {
  contentBytes: 0,
  contentEntries: 0,
  dirEntries: 0,
  dirBytes: 0,
}

export default function CacheSettingsPanel({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const preferences = useCachePreferences()
  const [usage, setUsage] = useState<LocalCacheUsage>(EMPTY_USAGE)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  const refreshUsage = useCallback(async () => {
    setLoading(true)
    try {
      setUsage(await getLocalCacheUsage())
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    let alive = true
    void getLocalCacheUsage().then((value) => {
      if (alive) setUsage(value)
    })
    return () => {
      alive = false
    }
  }, [active])

  const handleToggle = async (checked: boolean) => {
    setBusy(true)
    try {
      await updateCachePreferences({ enabled: checked })
      if (!checked) message.success(t('本地缓存已关闭并清空'))
      await refreshUsage()
    } finally {
      setBusy(false)
    }
  }

  const handleLimitChange = async (limitMb: number) => {
    setBusy(true)
    try {
      await updateCachePreferences({ limitMb })
      await refreshUsage()
    } finally {
      setBusy(false)
    }
  }

  const handleClear = async () => {
    setBusy(true)
    try {
      await clearAllLocalCaches()
      await refreshUsage()
      message.success(t('缓存已清空'))
    } finally {
      setBusy(false)
    }
  }

  const limitBytes = preferences.limitMb * 1024 * 1024
  const percent =
    limitBytes > 0
      ? Math.min(100, Math.round((usage.contentBytes / limitBytes) * 100))
      : 0
  const empty = usage.contentEntries === 0 && usage.dirEntries === 0

  return (
    <div className="dragon-cache-settings">
      <Typography.Title level={5}>{t('启用本地缓存')}</Typography.Title>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 12,
          maxWidth: 460,
        }}
      >
        <Switch
          checked={preferences.enabled}
          loading={busy}
          onChange={(checked) => void handleToggle(checked)}
          aria-label={t('启用本地缓存')}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('缓存目录列表和缩略图，减少网络请求；关闭后会清空已有缓存。')}
        </Typography.Text>
      </div>

      <Divider />
      <Typography.Title level={5}>{t('容量上限')}</Typography.Title>
      <Space direction="vertical" size={8} style={{ width: '100%', maxWidth: 360 }}>
        <Select
          value={preferences.limitMb}
          onChange={(value) => void handleLimitChange(value)}
          options={CACHE_LIMIT_OPTIONS.map((item) => ({
            value: item.mb,
            label: item.label,
          }))}
          disabled={!preferences.enabled || busy}
          style={{ width: '100%' }}
          aria-label={t('容量上限')}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('超出上限时会自动淘汰最久未使用的缓存内容。')}
        </Typography.Text>
      </Space>

      <Divider />
      <Typography.Title level={5}>
        <Space size={6}>
          {t('缓存占用')}
          {!preferences.enabled && <Tag>{t('本地缓存已关闭')}</Tag>}
          <Button
            size="small"
            type="text"
            icon={<RefreshCw size={14} />}
            loading={loading}
            onClick={() => void refreshUsage()}
            aria-label={t('刷新')}
          />
        </Space>
      </Typography.Title>
      <Progress
        percent={percent}
        showInfo={false}
        status={percent >= 100 ? 'exception' : 'normal'}
      />
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        <Typography.Text>
          {t('缩略图缓存 {{size}}（{{count}} 项）', {
            size: formatBytes(usage.contentBytes),
            count: usage.contentEntries,
          })}
        </Typography.Text>
        <Typography.Text type="secondary">
          {t('目录缓存 {{count}} 个目录（约 {{size}}）', {
            count: usage.dirEntries,
            size: formatBytes(usage.dirBytes),
          })}
        </Typography.Text>
      </Space>

      <Divider />
      <Typography.Title level={5}>{t('清空本地缓存')}</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, maxWidth: 460 }}>
        {t('清空后已缓存的目录和缩略图会被删除，再次打开需要重新下载。')}
      </Typography.Paragraph>
      <Popconfirm
        title={t('清空本地缓存')}
        description={t('清空后已缓存的目录和缩略图会被删除，再次打开需要重新下载。')}
        okText={t('清空')}
        cancelText={t('取消')}
        okButtonProps={{ danger: true }}
        onConfirm={() => void handleClear()}
      >
        <Button
          danger
          icon={<Trash2 size={15} />}
          loading={busy}
          disabled={empty}
        >
          {t('清空本地缓存')}
        </Button>
      </Popconfirm>
    </div>
  )
}
