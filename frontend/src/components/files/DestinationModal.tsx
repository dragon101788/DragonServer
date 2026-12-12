import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Breadcrumb, Button, Empty, Modal, Skeleton, Typography } from 'antd'
import { ArrowLeft, Folder } from 'lucide-react'
import { deviceCrumbLabel, isDevicePath } from '../../api/device'
import type { Entry } from '../../api/types'
import { dirname, joinPath, listDirectory, normalizePath } from '../../api/webdav'

interface DestinationModalProps {
  entry: Entry
  mode: 'move' | 'copy'
  onCancel: () => void
  onConfirm: (destinationDir: string) => Promise<void>
}

export function DestinationModal({ entry, mode, onCancel, onConfirm }: DestinationModalProps) {
  const [path, setPath] = useState(() => dirname(entry.path))
  const [busy, setBusy] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['dir', path],
    queryFn: ({ signal }) => listDirectory(path, signal),
  })

  const directories = useMemo(
    () => (data?.entries ?? []).filter((item) => item.type === 'directory'),
    [data?.entries],
  )

  const isInsideSelf =
    entry.type === 'directory' &&
    (path === entry.path || path.startsWith(`${normalizePath(entry.path)}/`))
  const isSameTarget = joinPath(path, entry.name) === normalizePath(entry.path)
  const cannotConfirm = isInsideSelf || isSameTarget

  const breadcrumbItems = useMemo(() => {
    const segments = path.split('/').filter(Boolean)
    const items: { title: React.ReactNode }[] = [
      {
        title: (
          <Typography.Link onClick={() => setPath('/')} style={{ fontSize: 13 }}>
            我的文件
          </Typography.Link>
        ),
      },
    ]
    let accumulated = ''
    segments.forEach((segment, index) => {
      accumulated += `/${segment}`
      const target = accumulated
      const isLast = index === segments.length - 1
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
  }, [path])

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
      title={mode === 'move' ? `移动「${entry.name}」` : `复制「${entry.name}」`}
      okText={mode === 'move' ? '移动到这里' : '复制到这里'}
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ disabled: cannotConfirm }}
      onOk={handleConfirm}
      onCancel={onCancel}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Button
          type="text"
          aria-label="返回上级目录"
          icon={<ArrowLeft size={16} />}
          disabled={path === '/'}
          onClick={() => setPath(dirname(path))}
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
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这个目录下没有子文件夹" />
        )}
      </div>

      {isInsideSelf && (
        <Typography.Text type="danger" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
          不能把文件夹移动到它自身或它的子目录中。
        </Typography.Text>
      )}
      {isSameTarget && !isInsideSelf && (
        <Typography.Text type="danger" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
          目标就是当前位置，请选择其他文件夹。
        </Typography.Text>
      )}
    </Modal>
  )
}
