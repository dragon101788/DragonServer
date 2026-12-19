import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Checkbox,
  Input,
  Modal,
  Segmented,
  Spin,
  Tag,
} from 'antd'
import {
  Copy,
  ExternalLink,
  Link2,
  RefreshCw,
  SquarePen,
  Trash2,
} from 'lucide-react'
import {
  deleteShare,
  listShares,
  resetShareLink,
  updateShare,
  type ShareRecord,
  type ShareViewMode,
} from '../../api/shares'
import i18n from '../../i18n'

function toLocalInput(seconds: number): string {
  const date = new Date(seconds * 1000)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  }
}

function statusLabel(record: ShareRecord): { text: string; color: string } {
  if (record.status === 'disabled') return { text: i18n.t('已停用'), color: 'default' }
  if (record.status === 'expired') return { text: i18n.t('已过期'), color: 'orange' }
  if (record.status === 'missing') return { text: i18n.t('源文件已失效'), color: 'red' }
  return { text: i18n.t('有效'), color: 'green' }
}

function expiryText(expiresAt: number | null): string {
  return expiresAt === null ? i18n.t('永久有效') : new Date(expiresAt * 1000).toLocaleString()
}

function viewModeLabel(mode: ShareViewMode): string {
  if (mode === 'grid') return i18n.t('网格')
  if (mode === 'photos') return i18n.t('照片墙')
  if (mode === 'theater') return i18n.t('影音')
  return i18n.t('列表')
}

function EditShareModal({
  record,
  onClose,
  onSaved,
}: {
  record: ShareRecord
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const isDirectory = record.kind === 'dir'
  const [title, setTitle] = useState(record.title)
  const [forever, setForever] = useState(record.expires_at === null)
  const [expiresInput, setExpiresInput] = useState(
    toLocalInput(record.expires_at ?? Math.floor(Date.now() / 1000) + 7 * 24 * 3600),
  )
  const [preview, setPreview] = useState(record.permissions.preview)
  const [download, setDownload] = useState(record.permissions.download)
  const [bundle, setBundle] = useState(record.permissions.bundle)
  const [viewMode, setViewMode] = useState<ShareViewMode>(record.view_mode || 'list')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const minTime = useMemo(() => toLocalInput(Math.floor(Date.now() / 1000) + 60), [])

  const save = async () => {
    setError('')
    let expiresAt: number | null = null
    if (!forever) {
      const timestamp = Date.parse(expiresInput)
      if (!Number.isFinite(timestamp)) {
        setError(t('请选择有效的失效时间'))
        return
      }
      expiresAt = Math.floor(timestamp / 1000)
      if (expiresAt <= Math.floor(Date.now() / 1000)) {
        setError(t('失效时间必须晚于当前时间'))
        return
      }
    }
    const trimmed = title.trim()
    if (!trimmed) {
      setError(t('标题不能为空'))
      return
    }
    setSaving(true)
    try {
      await updateShare(record.id, {
        title: trimmed,
        expires_at: expiresAt,
        allow_preview: preview,
        allow_download: download,
        allow_bundle: isDirectory && download && bundle,
        view_mode: isDirectory ? viewMode : 'list',
      })
      message.success(t('分享已更新'))
      onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      title={t('编辑分享')}
      onCancel={onClose}
      onOk={() => void save()}
      okText={t('保存')}
      confirmLoading={saving}
    >
      <div className="share-form">
        <div className="share-field">
          <span className="share-label">{t('标题')}</span>
          <Input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
        </div>
        <div className="share-field share-field-top">
          <span className="share-label">{t('有效期')}</span>
          <div className="share-permissions">
            <label>
              <Checkbox checked={forever} onChange={(event) => setForever(event.target.checked)} />
              <span>{t('永久有效')}</span>
            </label>
          </div>
        </div>
        {!forever && (
          <div className="share-field">
            <span className="share-label">{t('失效时间')}</span>
            <input
              className="share-native-input"
              type="datetime-local"
              min={minTime}
              value={expiresInput}
              onChange={(event) => setExpiresInput(event.target.value)}
            />
          </div>
        )}
        {isDirectory && (
          <div className="share-field">
            <span className="share-label">{t('浏览视图')}</span>
            <Segmented
              value={viewMode}
              onChange={(value) => setViewMode(value as ShareViewMode)}
              options={[
                { value: 'theater', label: t('影音') },
                { value: 'list', label: t('列表') },
                { value: 'grid', label: t('网格') },
                { value: 'photos', label: t('照片墙') },
              ]}
            />
            {viewMode === 'theater' && (
              <div className="dragon-share-note">
                {t('影音视图只展示当前目录里的视频和音乐，其他文件不会出现在分享页。')}
              </div>
            )}
          </div>
        )}
        <div className="share-field share-field-top">
          <span className="share-label">{t('允许的操作')}</span>
          <div className="share-permissions">
            <label>
              <Checkbox checked={preview} onChange={(event) => setPreview(event.target.checked)} />
              <span>{t('在线预览 / 播放')}</span>
            </label>
            <label>
              <Checkbox
                checked={download}
                onChange={(event) => {
                  const checked = event.target.checked
                  setDownload(checked)
                  if (!checked) setBundle(false)
                }}
              />
              <span>{t('下载')}</span>
            </label>
            {isDirectory && (
              <label>
                <Checkbox
                  checked={download && bundle}
                  disabled={!download}
                  onChange={(event) => setBundle(event.target.checked)}
                />
                <span>{t('勾选打包下载')}</span>
              </label>
            )}
          </div>
        </div>
        {error && <Alert type="error" showIcon message={error} />}
      </div>
    </Modal>
  )
}

export default function ShareManagerPanel({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const query = useQuery({
    queryKey: ['shares', 'mine'],
    queryFn: listShares,
    enabled: active,
  })
  const [editing, setEditing] = useState<ShareRecord | null>(null)

  useEffect(() => {
    if (active) void query.refetch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const handleCopy = async (record: ShareRecord) => {
    if (!record.url) {
      message.warning(t('服务端尚未配置分享域名，无法生成公开链接'))
      return
    }
    if (await copyText(record.url)) message.success(t('分享链接已复制'))
    else message.error(t('复制失败，请手动复制'))
  }

  const handleReset = (record: ShareRecord) => {
    modal.confirm({
      title: t('重置分享链接？'),
      content: t('重置后旧链接和已经打开的访问会立即失效，需要把新链接重新发给对方。'),
      okText: t('重置'),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await resetShareLink(record.id)
          await query.refetch()
          message.success(t('链接已重置'))
        } catch (reason) {
          message.error(reason instanceof Error ? reason.message : t('重置失败'))
        }
      },
    })
  }

  const handleToggle = async (record: ShareRecord) => {
    try {
      await updateShare(record.id, { enabled: !record.enabled })
      await query.refetch()
      message.success(record.enabled ? t('分享已停用') : t('分享已启用'))
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : t('操作失败'))
    }
  }

  const handleDelete = async (record: ShareRecord) => {
    try {
      await deleteShare(record.id)
      await query.refetch()
      message.success(t('分享已删除'))
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : t('删除失败'))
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
        message={t('加载分享列表失败')}
        description={query.error instanceof Error ? query.error.message : String(query.error)}
        action={
          <Button size="small" onClick={() => void query.refetch()}>
            {t('重试')}
          </Button>
        }
      />
    )
  }

  const shares = query.data?.shares ?? []

  return (
    <div className="share-manager">
      <div className="share-manager-head">
        <div>
          <h2>{t('我的分享')}</h2>
          <p className="muted">{t('这里只列出你创建的分享。拿到链接的人无需登录即可访问，直到过期或被停用。')}</p>
        </div>
        <Button icon={<RefreshCw size={14} />} onClick={() => void query.refetch()} loading={query.isFetching}>
          {t('刷新')}
        </Button>
      </div>

      {shares.length === 0 ? (
        <div className="share-empty">
          <Link2 size={28} />
          <p>{t('还没有分享。在文件管理器的文件或文件夹菜单里选择“分享”即可创建。')}</p>
        </div>
      ) : (
        <div className="share-list">
          {shares.map((record) => {
            const status = statusLabel(record)
            return (
              <article className="share-item" key={record.id}>
                <div className="share-item-main">
                  <div className="share-item-title">
                    <strong>{record.title || t('(无标题)')}</strong>
                    <Tag color={record.kind === 'dir' ? 'blue' : 'default'}>
                      {record.kind === 'dir' ? t('目录') : t('文件')}
                    </Tag>
                    {record.kind === 'dir' && (
                      <Tag>{viewModeLabel(record.view_mode || 'list')}</Tag>
                    )}
                    <Tag color={status.color}>{status.text}</Tag>
                  </div>
                  <div className="share-item-path" title={record.path}>
                    {record.path}
                  </div>
                  <div className="share-item-meta">
                    <span>{expiryText(record.expires_at)}</span>
                    <span>{t('访问 {{count}} 次', { count: record.visits })}</span>
                    <span>{t('下载 {{count}} 次', { count: record.downloads })}</span>
                    {record.last_access_at && (
                      <span>{t('最近访问 {{time}}', {
                        time: new Date(record.last_access_at * 1000).toLocaleString(),
                      })}</span>
                    )}
                  </div>
                  {record.url ? (
                    <div className="share-item-link">
                      <Link2 size={14} />
                      <span title={record.url}>{record.url}</span>
                    </div>
                  ) : (
                    <div className="share-item-link missing">{t('尚未配置分享域名，暂时无法生成链接')}</div>
                  )}
                </div>
                <div className="share-item-actions">
                  <Button
                    size="small"
                    icon={<Copy size={14} />}
                    disabled={!record.url}
                    onClick={() => void handleCopy(record)}
                  >
                    {t('复制链接')}
                  </Button>
                  {record.url && (
                    <Button
                      size="small"
                      icon={<ExternalLink size={14} />}
                      onClick={() => window.open(record.url as string, '_blank', 'noopener,noreferrer')}
                    >
                      {t('打开')}
                    </Button>
                  )}
                  <Button size="small" icon={<SquarePen size={14} />} onClick={() => setEditing(record)}>
                    {t('编辑')}
                  </Button>
                  <Button size="small" onClick={() => handleReset(record)}>
                    {t('重置链接')}
                  </Button>
                  <Button size="small" onClick={() => void handleToggle(record)}>
                    {record.enabled ? t('停用') : t('启用')}
                  </Button>
                  <Button size="small" danger icon={<Trash2 size={14} />} onClick={() => void handleDelete(record)}>
                    {t('删除')}
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {editing && (
        <EditShareModal
          record={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void query.refetch()
          }}
        />
      )}
    </div>
  )
}
