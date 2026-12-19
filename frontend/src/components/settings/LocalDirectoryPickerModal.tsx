import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, Breadcrumb, Button, Empty, Modal, Skeleton, Typography } from 'antd'
import { ArrowLeft, Folder } from 'lucide-react'
import {
  DEVICE_ROOT,
  SDCARD_ROOT,
  deviceCrumbLabel,
  deviceList,
  deviceVolumeLabel,
  isDevicePath,
  toNativePath,
} from '../../api/device'
import { dirname, normalizePath } from '../../api/webdav'
import i18n from '../../i18n'

interface LocalDirectoryPickerModalProps {
  open: boolean
  busy?: boolean
  onCancel: () => void
  /** 选中当前目录：nativePath 为手机上的绝对路径，label 为展示名称。 */
  onSelect: (nativePath: string, label: string) => void
}

function parentOf(path: string): string {
  const normalized = normalizePath(path)
  if (normalized === DEVICE_ROOT || normalized === SDCARD_ROOT) return DEVICE_ROOT
  // /_sdcard/<vol> 是「本机存储」里列出的存储卷入口，上一级回到本机存储。
  if (/^\/_sdcard\/[^/]+$/.test(normalized)) return DEVICE_ROOT
  const parent = dirname(normalized)
  if (!parent || parent === '/' || parent === '/_device' || parent === '/_sdcard') return DEVICE_ROOT
  return parent
}

function labelOf(path: string, fallback: string): string {
  const normalized = normalizePath(path)
  if (normalized === DEVICE_ROOT) return i18n.t('内部存储')
  if (normalized === SDCARD_ROOT) return i18n.t('SD 卡')
  const volume = /^\/_sdcard\/([^/]+)$/.exec(normalized)
  if (volume) return i18n.t('SD 卡 · {{name}}', { name: deviceVolumeLabel(volume[1]) })
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] || fallback
}

/** 在手机本机存储里选择一个文件夹作为共享目录（Android 被访问端）。 */
export default function LocalDirectoryPickerModal({
  open,
  busy,
  onCancel,
  onSelect,
}: LocalDirectoryPickerModalProps) {
  const { t } = useTranslation()
  const [path, setPath] = useState(DEVICE_ROOT)

  useEffect(() => {
    if (open) setPath(DEVICE_ROOT)
  }, [open])

  const { data, isLoading, error } = useQuery({
    queryKey: ['local-dir-picker', path],
    queryFn: ({ signal }) => deviceList(path, signal),
    enabled: open,
  })

  const directories = useMemo(
    () =>
      (data?.entries ?? []).filter(
        (item) =>
          item.type === 'directory'
          // 本机存储里的受限目录（Android/data、Android/obb）不能共享，避免选中后无法访问。
          && !(item.limits.length === 0 && item.path.startsWith(`${DEVICE_ROOT}/`)),
      ),
    [data?.entries],
  )

  const breadcrumbItems = useMemo(() => {
    const normalized = normalizePath(path)
    const rawSegments = normalized.split('/').filter(Boolean)
    const items: { title: React.ReactNode }[] = [
      {
        title: (
          <Typography.Link onClick={() => setPath(DEVICE_ROOT)} style={{ fontSize: 13 }}>
            {t('本机存储')}
          </Typography.Link>
        ),
      },
    ]
    let accumulated = ''
    rawSegments.forEach((segment, index) => {
      if (accumulated === '' && segment === '_device') {
        accumulated = DEVICE_ROOT
        return
      }
      accumulated = accumulated ? `${accumulated}/${segment}` : `/${segment}`
      const target = accumulated
      const isLast = index === rawSegments.length - 1
      const label = isDevicePath(target) ? deviceCrumbLabel(segment, target) : segment
      items.push({
        title: isLast ? (
          <span style={{ fontSize: 13 }}>{label}</span>
        ) : (
          <Typography.Link onClick={() => setPath(target)} style={{ fontSize: 13 }}>
            {label}
          </Typography.Link>
        ),
      })
    })
    return items
  }, [path, t])

  const handleConfirm = () => {
    try {
      const nativePath = toNativePath(path)
      onSelect(nativePath, labelOf(path, nativePath))
    } catch {
      /* 无法转换的路径不提交，按钮保持可用以便重新选择 */
    }
  }

  return (
    <Modal
      open={open}
      title={t('选择要共享的文件夹')}
      okText={t('共享此文件夹')}
      cancelText={t('取消')}
      confirmLoading={busy}
      onOk={handleConfirm}
      onCancel={onCancel}
      destroyOnHidden
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Button
          type="text"
          aria-label={t('返回上级目录')}
          icon={<ArrowLeft size={16} />}
          disabled={path === DEVICE_ROOT}
          onClick={() => setPath(parentOf(path))}
        />
        <Breadcrumb items={breadcrumbItems} />
      </div>

      {error && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 10 }}
          message={error instanceof Error ? error.message : String(error)}
        />
      )}

      <div className="dragon-dest-list">
        {isLoading ? (
          <Skeleton active paragraph={{ rows: 4 }} />
        ) : directories.length ? (
          directories.map((directory) => (
            <button
              key={directory.path}
              type="button"
              className="dragon-dest-item"
              onClick={() => setPath(directory.path)}
            >
              <span className="dragon-file-icon directory">
                <Folder size={18} strokeWidth={1.8} />
              </span>
              <span className="name-text">{directory.name}</span>
            </button>
          ))
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={t('这个目录下没有子文件夹')}
          />
        )}
      </div>

      <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
        {t('当前选择：{{path}}', { path: toSafeNativePath(path) })}
      </Typography.Paragraph>
    </Modal>
  )
}

function toSafeNativePath(path: string): string {
  try {
    return toNativePath(path)
  } catch {
    return path
  }
}
