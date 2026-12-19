import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, Breadcrumb, Button, Empty, Modal, Skeleton, Typography } from 'antd'
import { ArrowLeft, Folder } from 'lucide-react'
import {
  DEVICE_ROOT,
  SDCARD_ROOT,
  deviceCrumbLabel,
  isDesktopLocalDevice,
  isDevicePath,
  toNativePath,
} from '../api/device'
import {
  buildRemotePath,
  isRemotePath,
  loadRemotePeers,
  parseRemotePath,
  remoteCrumbLabel,
} from '../api/remote'
import { dirname, listDirectory, normalizePath } from '../api/webdav'

export interface ChatDirectoryChoice {
  contextPath: string
  clientDir: string | null
}

interface ChatDirectoryPickerProps {
  open: boolean
  /** null=服务器，local=当前电脑，其余为 P2P 设备 id。 */
  target: string | null
  hostName: string
  initialPath?: string | null
  onCancel: () => void
  onSelect: (choice: ChatDirectoryChoice) => void | Promise<void>
}

function pickInitialPath(target: string | null, root: string, initial?: string | null): string {
  const raw = String(initial || '').trim()
  if (!raw) return root
  const normalized = normalizePath(raw)
  if (target === null) {
    if (isDevicePath(normalized) || isRemotePath(normalized)) return root
    return normalized
  }
  if (target === 'local') {
    return isDevicePath(normalized) ? normalized : root
  }
  if (isRemotePath(normalized) && parseRemotePath(normalized)?.deviceId === target) {
    return normalized
  }
  return root
}

function parentOf(path: string, root: string): string {
  const normalized = normalizePath(path)
  if (normalized === root) return root
  if (root === DEVICE_ROOT) {
    if (normalized === SDCARD_ROOT) return DEVICE_ROOT
    if (/^\/_sdcard\/[^/]+$/.test(normalized)) return DEVICE_ROOT
    const parent = dirname(normalized)
    if (!parent || parent === '/' || parent === '/_device' || parent === '/_sdcard') {
      return DEVICE_ROOT
    }
    return parent
  }
  const parent = dirname(normalized)
  const withinRoot = root === '/'
    ? parent.startsWith('/')
    : parent === root || parent.startsWith(`${root}/`)
  if (!parent || !withinRoot) return root
  return parent
}

function joinTargetNativePath(root: string, prefix: string, rel: string): string {
  const sep = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : '/'
  const cleanRoot = root === sep ? sep : root.replace(/[\\/]+$/, '')
  const rest = [prefix, rel]
    .filter(Boolean)
    .join('/')
    .replace(/^\/+|\/+$/g, '')
  if (!rest) return root
  const nativeRest = rest.split('/').filter(Boolean).join(sep)
  return cleanRoot === sep ? `${sep}${nativeRest}` : `${cleanRoot}${sep}${nativeRest}`
}

async function resolveClientDir(target: string | null, path: string): Promise<string | null> {
  if (target === null) return null
  if (target === 'local') {
    try {
      return toNativePath(path) || null
    } catch {
      return null
    }
  }
  const parsed = parseRemotePath(path)
  if (!parsed?.deviceId || !parsed.accessId) return null
  try {
    const devices = await loadRemotePeers()
    const device = devices.find((item) => item.id === parsed.deviceId)
    const access = (device?.access || []).find((item) => item.id === parsed.accessId)
    if (!access?.root_path) return null
    return joinTargetNativePath(access.root_path, access.prefix || '', parsed.rel || '')
  } catch {
    return null
  }
}

/** 新对话页的目录选择弹窗：按当前主机列出服务器云盘 / 本机磁盘 / 远程共享目录。 */
export default function ChatDirectoryPicker({
  open,
  target,
  hostName,
  initialPath,
  onCancel,
  onSelect,
}: ChatDirectoryPickerProps) {
  const { t } = useTranslation()
  const root = useMemo(() => {
    if (target === null) return '/'
    if (target === 'local') return DEVICE_ROOT
    return buildRemotePath(target)
  }, [target])

  const [path, setPath] = useState(root)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    if (!open) return
    setPath(pickInitialPath(target, root, initialPath))
    setConfirming(false)
  }, [initialPath, open, root, target])

  const { data, isLoading, error } = useQuery({
    queryKey: ['chat-dir-picker', target ?? 'server', path],
    queryFn: ({ signal }) => listDirectory(path, signal),
    enabled: open,
    retry: false,
  })

  const directories = useMemo(
    () =>
      (data?.entries ?? []).filter(
        (item) =>
          item.type === 'directory'
          // 安卓受限目录不能作为工作目录（Android/data、Android/obb 等）。
          && !(item.limits.length === 0 && item.path.startsWith(`${DEVICE_ROOT}/`)),
      ),
    [data?.entries],
  )

  const rootLabel = target === null
    ? t('我的文件')
    : target === 'local'
      ? (isDesktopLocalDevice() ? t('此电脑') : t('本机存储'))
      : hostName

  const breadcrumbItems = useMemo(() => {
    const normalized = normalizePath(path)
    const relative = root === '/'
      ? normalized.slice(1)
      : normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : ''
    const segments = relative.split('/').filter(Boolean)
    const items: { title: React.ReactNode }[] = [
      {
        title: (
          <Typography.Link onClick={() => setPath(root)} style={{ fontSize: 13 }}>
            {rootLabel}
          </Typography.Link>
        ),
      },
    ]
    let accumulated = root === '/' ? '' : root
    segments.forEach((segment, index) => {
      accumulated = accumulated ? `${accumulated}/${segment}` : `/${segment}`
      const targetPath = accumulated
      const isLast = index === segments.length - 1
      const label = isDevicePath(targetPath)
        ? deviceCrumbLabel(segment, targetPath)
        : isRemotePath(targetPath)
          ? remoteCrumbLabel(segment)
          : segment
      items.push({
        title: isLast ? (
          <span style={{ fontSize: 13 }}>{label}</span>
        ) : (
          <Typography.Link onClick={() => setPath(targetPath)} style={{ fontSize: 13 }}>
            {label}
          </Typography.Link>
        ),
      })
    })
    return items
  }, [path, root, rootLabel])

  const displayPath = useMemo(() => {
    if (target === 'local') {
      try {
        return toNativePath(path)
      } catch {
        return path === DEVICE_ROOT
          ? (isDesktopLocalDevice() ? t('此电脑') : t('本机存储'))
          : path
      }
    }
    return path
  }, [path, t, target])

  const handleConfirm = async () => {
    if (confirming) return
    setConfirming(true)
    try {
      const selected = normalizePath(path)
      const clientDir = await resolveClientDir(target, selected)
      await onSelect({ contextPath: selected, clientDir })
    } finally {
      setConfirming(false)
    }
  }

  return (
    <Modal
      open={open}
      title={t('选择目录 · {{host}}', { host: hostName })}
      okText={t('选择此目录')}
      cancelText={t('取消')}
      confirmLoading={confirming}
      onOk={() => void handleConfirm()}
      onCancel={onCancel}
      destroyOnHidden
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Button
          type="text"
          aria-label={t('返回上级目录')}
          icon={<ArrowLeft size={16} />}
          disabled={path === root}
          onClick={() => setPath(parentOf(path, root))}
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
        {t('当前选择：{{path}}', { path: displayPath })}
      </Typography.Paragraph>
    </Modal>
  )
}
