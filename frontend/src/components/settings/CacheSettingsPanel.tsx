import { useCallback, useEffect, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Checkbox,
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
  CACHE_FILE_LIMIT_OPTIONS,
  CACHE_FILE_TYPES,
  CACHE_FILE_TYPE_LABELS,
  CACHE_LIMIT_OPTIONS,
  clearDirectoryCache,
  clearSmallFileCache,
  clearThumbnailCache,
  getLocalCacheUsage,
  updateCachePreferences,
  useCachePreferences,
  type CacheFileType,
  type CachePreferencesPatch,
  type LocalCacheUsage,
} from '../../cache/cacheControl'
import { formatBytes } from '../../utils/format'
import CacheUsagePie from './CacheUsagePie'

function emptyUsage(): LocalCacheUsage {
  return {
    contentBytes: 0,
    contentEntries: 0,
    thumbBytes: 0,
    thumbEntries: 0,
    fileBytes: 0,
    fileEntries: 0,
    fileGroups: Object.fromEntries(
      CACHE_FILE_TYPES.map((group) => [group, { bytes: 0, entries: 0 }]),
    ) as LocalCacheUsage['fileGroups'],
    dirEntries: 0,
    dirBytes: 0,
  }
}

export default function CacheSettingsPanel({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const preferences = useCachePreferences()
  const [usage, setUsage] = useState<LocalCacheUsage>(emptyUsage)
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

  const applyPatch = useCallback(
    async (patch: CachePreferencesPatch) => {
      setBusy(true)
      try {
        await updateCachePreferences(patch)
        await refreshUsage()
      } finally {
        setBusy(false)
      }
    },
    [refreshUsage],
  )

  const handleToggle = async (checked: boolean) => {
    await applyPatch({ enabled: checked })
    if (!checked) message.success(t('本地缓存已关闭并清空'))
  }

  const handleLimitChange = async (limitMb: number) => {
    await applyPatch({ limitMb })
  }

  const handleMaxFileChange = async (maxFileMb: number) => {
    await applyPatch({ maxFileMb })
  }

  const handleClearThumbnails = async () => {
    setBusy(true)
    try {
      await clearThumbnailCache()
      await refreshUsage()
      message.success(t('缩略图缓存已清空'))
    } finally {
      setBusy(false)
    }
  }

  const handleClearFiles = async () => {
    setBusy(true)
    try {
      await clearSmallFileCache()
      await refreshUsage()
      message.success(t('小文件缓存已清空'))
    } finally {
      setBusy(false)
    }
  }

  const handleClearDirectories = async () => {
    setBusy(true)
    try {
      await clearDirectoryCache()
      await refreshUsage()
      message.success(t('目录缓存已清空'))
    } finally {
      setBusy(false)
    }
  }

  const limitBytes = preferences.limitMb * 1024 * 1024
  const percent =
    limitBytes > 0
      ? Math.min(100, Math.round((usage.contentBytes / limitBytes) * 100))
      : 0
  const disabledCategory = !preferences.enabled || busy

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
          {t('缓存目录列表、缩略图以及文本、图片、音乐、小视频、压缩包等内容，减少网络请求；关闭后会清空已有缓存。')}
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
          {t('超出上限时会自动淘汰最久未使用的缓存内容；实际可用容量还受浏览器或系统分配的存储配额限制。')}
        </Typography.Text>
        <Typography.Text style={{ fontSize: 13 }}>
          {t('单个文件缓存上限')}
        </Typography.Text>
        <Select
          value={preferences.maxFileMb}
          onChange={(value) => void handleMaxFileChange(value)}
          options={CACHE_FILE_LIMIT_OPTIONS.map((item) => ({
            value: item.mb,
            label: item.label,
          }))}
          disabled={!preferences.enabled || busy}
          style={{ width: '100%' }}
          aria-label={t('单个文件缓存上限')}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('超过该大小的图片、音乐、视频、压缩包等文件不会写入本地缓存；预览仍可正常使用。')}
        </Typography.Text>
      </Space>

      <Divider />
      <Typography.Title level={5}>{t('缓存内容')}</Typography.Title>
      <Space direction="vertical" size={8} style={{ maxWidth: 460 }}>
        <Checkbox
          checked={preferences.cacheListings}
          disabled={disabledCategory}
          onChange={(event) =>
            void applyPatch({ cacheListings: event.target.checked })
          }
        >
          {t('目录列表')}
        </Checkbox>
        <Checkbox
          checked={preferences.cacheThumbnails}
          disabled={disabledCategory}
          onChange={(event) =>
            void applyPatch({ cacheThumbnails: event.target.checked })
          }
        >
          {t('缩略图')}
        </Checkbox>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('小文件缓存类型（取消勾选会清空该类已缓存内容）：')}
        </Typography.Text>
        {CACHE_FILE_TYPES.map((group: CacheFileType) => (
          <Checkbox
            key={group}
            checked={preferences.fileTypes[group] !== false}
            disabled={disabledCategory}
            onChange={(event) =>
              void applyPatch({
                fileTypes: { [group]: event.target.checked },
              })
            }
          >
            {t(CACHE_FILE_TYPE_LABELS[group])}
          </Checkbox>
        ))}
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
      <CacheUsagePie usage={usage} />
      <Space direction="vertical" size={8} style={{ width: '100%', maxWidth: 560 }}>
        <Space size={8} wrap>
          <Typography.Text>
            {t('缩略图缓存 {{size}}（{{count}} 项）', {
              size: formatBytes(usage.thumbBytes),
              count: usage.thumbEntries,
            })}
          </Typography.Text>
          <Popconfirm
            title={t('清空缩略图缓存')}
            description={t('清空后已缓存的缩略图会被删除，再次浏览需要重新下载。')}
            okText={t('清空')}
            cancelText={t('取消')}
            okButtonProps={{ danger: true }}
            onConfirm={() => void handleClearThumbnails()}
          >
            <Button
              size="small"
              danger
              icon={<Trash2 size={13} />}
              loading={busy}
              disabled={usage.thumbEntries === 0}
            >
              {t('清空缩略图')}
            </Button>
          </Popconfirm>
        </Space>
        <Space size={8} wrap>
          <Typography.Text>
            {t('小文件缓存 {{size}}（{{count}} 项）', {
              size: formatBytes(usage.fileBytes),
              count: usage.fileEntries,
            })}
          </Typography.Text>
          <Popconfirm
            title={t('清空小文件缓存')}
            description={t('清空后已缓存的预览内容会被删除，再次打开需要重新下载。')}
            okText={t('清空')}
            cancelText={t('取消')}
            okButtonProps={{ danger: true }}
            onConfirm={() => void handleClearFiles()}
          >
            <Button
              size="small"
              danger
              icon={<Trash2 size={13} />}
              loading={busy}
              disabled={usage.fileEntries === 0}
            >
              {t('清空小文件')}
            </Button>
          </Popconfirm>
        </Space>
        <Space size={8} wrap>
          <Typography.Text type="secondary">
            {t('目录缓存 {{count}} 个目录（约 {{size}}）', {
              count: usage.dirEntries,
              size: formatBytes(usage.dirBytes),
            })}
          </Typography.Text>
          <Popconfirm
            title={t('清空目录缓存')}
            description={t('清空后已缓存的目录列表会被删除，再次打开需要重新获取。')}
            okText={t('清空')}
            cancelText={t('取消')}
            okButtonProps={{ danger: true }}
            onConfirm={() => void handleClearDirectories()}
          >
            <Button
              size="small"
              danger
              icon={<Trash2 size={13} />}
              loading={busy}
              disabled={usage.dirEntries === 0}
            >
              {t('清空目录缓存')}
            </Button>
          </Popconfirm>
        </Space>
      </Space>

    </div>
  )
}
