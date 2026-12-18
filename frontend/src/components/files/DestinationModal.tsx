import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Breadcrumb, Button, Empty, Modal, Skeleton, Typography } from 'antd'
import { ArrowLeft, Folder } from 'lucide-react'
import { deviceCrumbLabel, isDevicePath } from '../../api/device'
import { REMOTE_ROOT, isRemotePath, parseRemotePath, remoteCrumbLabel } from '../../api/remote'
import type { Entry } from '../../api/types'
import { dirname, joinPath, listDirectory, normalizePath } from '../../api/webdav'

interface DestinationModalProps {
  entries: Entry[]
  mode: 'move' | 'copy'
  onCancel: () => void
  onConfirm: (destinationDir: string) => Promise<void> | void
  /** 限制可浏览的根目录；仅本机模式传入 /_device。 */
  rootPath?: string
  rootLabel?: string
}

export function DestinationModal({
  entries,
  mode,
  onCancel,
  onConfirm,
  rootPath,
  rootLabel,
}: DestinationModalProps) {
  const { t } = useTranslation()
  const root = rootPath ?? '/'
  const primary = entries[0]
  const [path, setPath] = useState(() => dirname(primary?.path ?? '/'))
  const [busy, setBusy] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['dir', path],
    queryFn: ({ signal }) => listDirectory(path, signal),
  })

  const directories = useMemo(
    () => (data?.entries ?? []).filter((item) => item.type === 'directory'),
    [data?.entries],
  )

  const isInsideSelf = entries.some(
    (entry) =>
      entry.type === 'directory'
      && (path === entry.path || path.startsWith(`${normalizePath(entry.path)}/`)),
  )
  const isSameTarget =
    entries.length > 0
    && entries.every((entry) => joinPath(path, entry.name) === normalizePath(entry.path))
  const cannotConfirm = entries.length === 0 || isInsideSelf || isSameTarget

  const breadcrumbItems = useMemo(() => {
    const relative = root === '/' ? path.slice(1) : path.slice(root.length + 1)
    const segments = relative.split('/').filter(Boolean)
    const remoteRoot = isRemotePath(root) ? parseRemotePath(root) : null
    const defaultRootLabel = root === '/'
      ? t('我的文件')
      : root === REMOTE_ROOT
        ? t('远程设备')
        : remoteRoot
          ? remoteCrumbLabel(remoteRoot.accessId)
          : t('本机存储')
    const items: { title: React.ReactNode }[] = [
      {
        title: (
          <Typography.Link onClick={() => setPath(root)} style={{ fontSize: 13 }}>
            {rootLabel ?? defaultRootLabel}
          </Typography.Link>
        ),
      },
    ]
    let accumulated = root === '/' ? '' : root
    const remotePrefix = remoteRoot ? `${remoteRoot.deviceId}` : ''
    segments.forEach((segment, index) => {
      accumulated += `/${segment}`
      const target = accumulated
      const isLast = index === segments.length - 1
      const label = isDevicePath(target)
        ? deviceCrumbLabel(segment, target)
        : isRemotePath(target) && remotePrefix
          ? remoteCrumbLabel(segment)
          : segment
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
  }, [path, root, rootLabel, t])

  const handleConfirm = async () => {
    if (cannotConfirm) return
    setBusy(true)
    try {
      await onConfirm(path)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      title={entries.length > 1
        ? mode === 'move'
          ? t('移动选中的 {{count}} 项', { count: entries.length })
          : t('复制选中的 {{count}} 项', { count: entries.length })
        : mode === 'move'
          ? t('移动「{{name}}」', { name: primary?.name ?? '' })
          : t('复制「{{name}}」', { name: primary?.name ?? '' })}
      okText={mode === 'move' ? t('移动到这里') : t('复制到这里')}
      cancelText={t('取消')}
      confirmLoading={busy}
      okButtonProps={{ disabled: cannotConfirm }}
      onOk={handleConfirm}
      onCancel={onCancel}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Button
          type="text"
          aria-label={t('返回上级目录')}
          icon={<ArrowLeft size={16} />}
          disabled={path === root}
          onClick={() => {
            const parent = dirname(path)
            setPath(root !== '/' && !parent.startsWith(root) ? root : parent)
          }}
        />
        <Breadcrumb items={breadcrumbItems} />
      </div>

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

      {isInsideSelf && (
        <Typography.Text type="danger" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
          {t('不能把文件夹移动到它自身或它的子目录中。')}
        </Typography.Text>
      )}
      {isSameTarget && !isInsideSelf && (
        <Typography.Text type="danger" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
          {t('目标就是当前位置，请选择其他文件夹。')}
        </Typography.Text>
      )}
    </Modal>
  )
}
