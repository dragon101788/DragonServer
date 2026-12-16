import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, App as AntdApp, Button, Checkbox, Input, Modal, Segmented, Select } from 'antd'
import { Copy, Link2 } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import type { Entry } from '../../api/types'
import { createShare, type ShareRecord, type ShareViewMode } from '../../api/shares'

type ExpiryMode = '1d' | '7d' | '30d' | '365d' | 'custom' | 'forever'

const EXPIRY_OPTIONS: { value: ExpiryMode; label: string; days?: number }[] = [
  { value: '1d', label: '1 天', days: 1 },
  { value: '7d', label: '7 天', days: 7 },
  { value: '30d', label: '30 天', days: 30 },
  { value: '365d', label: '1 年', days: 365 },
  { value: 'custom', label: '自定义时间' },
  { value: 'forever', label: '永久有效' },
]

function toLocalInput(date: Date): string {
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

interface ShareDialogProps {
  entry: Entry
  onClose: () => void
}

export function ShareDialog({ entry, onClose }: ShareDialogProps) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const isDirectory = entry.type === 'directory'
  const [mode, setMode] = useState<ExpiryMode>('7d')
  const [customTime, setCustomTime] = useState(() => toLocalInput(new Date(Date.now() + 24 * 3600 * 1000)))
  const [title, setTitle] = useState('')
  const [allowPreview, setAllowPreview] = useState(true)
  const [allowDownload, setAllowDownload] = useState(false)
  const [allowBundle, setAllowBundle] = useState(false)
  const [viewMode, setViewMode] = useState<ShareViewMode>(isDirectory ? 'theater' : 'list')
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<ShareRecord | null>(null)
  const [error, setError] = useState('')

  const minTime = useMemo(() => toLocalInput(new Date(Date.now() + 60 * 1000)), [])

  const resolveExpiry = (): number | null | undefined => {
    if (mode === 'forever') return null
    if (mode === 'custom') {
      const timestamp = Date.parse(customTime)
      if (!Number.isFinite(timestamp)) return undefined
      const seconds = Math.floor(timestamp / 1000)
      if (seconds <= Math.floor(Date.now() / 1000)) return -1
      return seconds
    }
    const option = EXPIRY_OPTIONS.find((item) => item.value === mode)
    return Math.floor(Date.now() / 1000) + (option?.days ?? 7) * 24 * 3600
  }

  const handleCreate = async () => {
    if (creating) return
    setError('')
    const expiresAt = resolveExpiry()
    if (expiresAt === -1) {
      setError(t('失效时间必须晚于当前时间'))
      return
    }
    if (expiresAt === undefined) {
      setError(t('请选择有效的失效时间'))
      return
    }
    setCreating(true)
    try {
      const record = await createShare({
        path: entry.path,
        title: title.trim() || undefined,
        expires_at: expiresAt,
        permissions: {
          preview: allowPreview,
          download: allowDownload,
          bundle: isDirectory && allowDownload && allowBundle,
        },
        view_mode: isDirectory ? viewMode : undefined,
      })
      setCreated(record)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setCreating(false)
    }
  }

  const handleCopy = async () => {
    if (!created?.url) return
    if (await copyText(created.url)) {
      message.success(t('分享链接已复制'))
    } else {
      message.error(t('复制失败，请手动选择链接复制'))
    }
  }

  const link = created?.url || ''

  return (
    <Modal
      open
      title={t('分享「{{name}}」', { name: entry.name })}
      width={580}
      onCancel={onClose}
      footer={
        created
          ? [
              <Button key="close" onClick={onClose}>
                {t('关闭')}
              </Button>,
              <Button
                key="copy"
                type="primary"
                icon={<Copy size={15} />}
                disabled={!link}
                onClick={() => void handleCopy()}
              >
                {t('复制链接')}
              </Button>,
            ]
          : [
              <Button key="cancel" onClick={onClose}>
                {t('取消')}
              </Button>,
              <Button key="create" type="primary" loading={creating} onClick={() => void handleCreate()}>
                {t('创建分享')}
              </Button>,
            ]
      }
    >
      {!created ? (
        <div className="share-form">
          <div className="share-field">
            <span className="share-label">{t('有效期')}</span>
            <Select
              value={mode}
              onChange={(value) => setMode(value)}
              style={{ width: 160 }}
              options={EXPIRY_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))}
            />
          </div>
          {mode === 'custom' && (
            <div className="share-field">
              <span className="share-label">{t('失效时间')}</span>
              <input
                className="share-native-input"
                type="datetime-local"
                min={minTime}
                value={customTime}
                onChange={(event) => setCustomTime(event.target.value)}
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
                  {t('影音视图只展示当前目录里的视频和音乐，其他文件不会出现在分享页，适合做播单式分享。')}
                </div>
              )}
            </div>
          )}
          <div className="share-field">
            <span className="share-label">{t('标题')}</span>
            <Input
              value={title}
              maxLength={120}
              placeholder={entry.name}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="share-field share-field-top">
            <span className="share-label">{t('允许的操作')}</span>
            <div className="share-permissions">
              <label>
                <Checkbox checked={allowPreview} onChange={(event) => setAllowPreview(event.target.checked)} />
                <span>{t('在线预览 / 播放')}</span>
              </label>
              <label>
                <Checkbox
                  checked={allowDownload}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setAllowDownload(checked)
                    if (!checked) setAllowBundle(false)
                  }}
                />
                <span>{t('下载')}</span>
              </label>
              {isDirectory && (
                <label>
                  <Checkbox
                    checked={allowDownload && allowBundle}
                    disabled={!allowDownload}
                    onChange={(event) => setAllowBundle(event.target.checked)}
                  />
                  <span>{t('勾选打包下载')}</span>
                </label>
              )}
            </div>
          </div>
          {mode === 'forever' && (
            <Alert
              type="warning"
              showIcon
              message={t('永久分享会一直有效，直到你删除或停用账号、主动停用分享，或分享的文件被移走/删除。')}
            />
          )}
          {error && <Alert type="error" showIcon message={error} />}
          <div className="dragon-share-note">
            {t('链接是唯一的访问凭证，任何拿到链接的人都能在有效期内查看被分享的内容，无需登录。')}
          </div>
        </div>
      ) : (
        <div className="share-result">
          <Alert
            type="success"
            showIcon
            icon={<Link2 size={16} />}
            message={t('分享已创建')}
            description={
              created.url
                ? t('有效期：{{value}}', {
                    value:
                      created.expires_at === null
                        ? t('永久有效')
                        : new Date(created.expires_at * 1000).toLocaleString(),
                  })
                : t('服务端尚未配置分享域名，暂时无法生成公开链接。')
            }
          />
          {created.url ? (
            <>
              <Input
                readOnly
                value={created.url}
                onFocus={(event) => event.currentTarget.select()}
                addonAfter={
                  <Button type="link" size="small" onClick={() => void handleCopy()}>
                    {t('复制')}
                  </Button>
                }
              />
              <div className="share-qr">
                <QRCodeSVG value={created.url} size={132} marginSize={2} />
                <span className="muted">{t('手机扫码打开')}</span>
              </div>
            </>
          ) : (
            <Alert
              type="warning"
              showIcon
              message={t('请先配置分享域名（见 docs/sharing.md），然后重新创建分享。')}
            />
          )}
          <div className="dragon-share-note">
            {t('重置链接或停用分享后，旧链接会立即失效。可以在「设置 → 我的分享」中管理。')}
          </div>
        </div>
      )}
    </Modal>
  )
}
