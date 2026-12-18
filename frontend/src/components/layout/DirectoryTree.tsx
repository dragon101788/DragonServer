import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Folder, FolderOpen } from 'lucide-react'
import {
  DEVICE_ROOT,
  SDCARD_ROOT,
  isDesktopLocalDevice,
  isDevicePath,
} from '../../api/device'
import { REMOTE_ROOT, isRemotePath, loadRemotePeers } from '../../api/remote'
import { dirname } from '../../api/webdav'
import type { Entry } from '../../api/types'
import { useAuthStore } from '../../stores/auth'
import { useUiStore } from '../../stores/ui'
import { useDirectoryListing } from '../../hooks/useDirectoryListing'
import { can } from '../../utils/permissions'
import { isSameOrInside } from '../../utils/paths'
import {
  DRAG_ENTRIES_MIME,
  getCurrentDragEntries,
  resolveDragEntries,
  setCurrentDragEntries,
} from '../../utils/dragDrop'

interface DirectoryTreeProps {
  currentPath: string
  onNavigate: (path: string) => void
  /** 把网格里拖动的条目放到目录树中的目标文件夹。 */
  onDropEntries?: (items: Entry[], destination: Entry, mode: 'move' | 'copy') => void
  /** 从系统（或客户端拖出后拖回）放到目录树：上传或站内移动。 */
  onDropFiles?: (files: File[], destination: Entry, copy: boolean) => void
  /** 拖到目录树时收起全局上传遮罩。 */
  onTreeDragOver?: () => void
  /** 当前拖拽是否来自桌面客户端的原生拖出（用于提示移动/复制）。 */
  isNativeDrag?: () => boolean
  /** 右键目录树节点（打开与网格一致的条目操作菜单）。 */
  onContextMenu?: (entry: Entry, event: ReactMouseEvent<HTMLDivElement>) => void
}

// 展开状态按用户隔离，避免切换账号后看到上一个用户的目录展开项。
const STORAGE_PREFIX = 'dragon.treeExpanded'
const CLOUD_ROOT: Entry = {
  path: '/',
  name: '我的文件',
  type: 'directory',
  readonly: false,
  contentType: '',
  size: 0,
  created: '',
  modified: '',
  limits: [],
}

// 桌面端本机/网络位置模式下，目录树根节点切换到「此电脑」，与本机文件资源管理器一致。
const DEVICE_TREE_ROOT: Entry = {
  path: DEVICE_ROOT,
  name: '此电脑',
  type: 'directory',
  readonly: true,
  contentType: 'httpd/unix-directory',
  size: 0,
  created: '',
  modified: '',
  limits: [],
}

const REMOTE_TREE_ROOT: Entry = {
  path: REMOTE_ROOT,
  name: '远程设备',
  type: 'directory',
  readonly: true,
  contentType: 'httpd/unix-directory',
  size: 0,
  created: '',
  modified: '',
  limits: [],
}

function treeRootEntry(currentPath: string): Entry {
  if (isRemotePath(currentPath)) return REMOTE_TREE_ROOT
  if (!isDevicePath(currentPath)) return CLOUD_ROOT
  if (!isDesktopLocalDevice()) {
    return currentPath === SDCARD_ROOT || currentPath.startsWith(`${SDCARD_ROOT}/`)
      ? { ...DEVICE_TREE_ROOT, path: SDCARD_ROOT, name: 'SD 卡' }
      : { ...DEVICE_TREE_ROOT, name: '本机存储' }
  }
  return DEVICE_TREE_ROOT
}

function storageKey(username: string | null): string {
  return username ? `${STORAGE_PREFIX}:${username}` : STORAGE_PREFIX
}

function readExpanded(username: string | null): Set<string> {
  try {
    const raw = localStorage.getItem(storageKey(username))
    if (!raw) return new Set(['/'])
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((value): value is string => typeof value === 'string'))
    }
  } catch {
    /* 忽略损坏的本地状态 */
  }
  return new Set(['/'])
}

function ancestorsOf(path: string): string[] {
  if (isRemotePath(path)) {
    const result = [REMOTE_ROOT]
    if (path === REMOTE_ROOT) return result
    let accumulated = REMOTE_ROOT
    for (const part of path.slice(REMOTE_ROOT.length).split('/').filter(Boolean)) {
      accumulated += `/${part}`
      result.push(accumulated)
    }
    return result
  }
  if (isDevicePath(path)) {
    const root =
      path === SDCARD_ROOT || path.startsWith(`${SDCARD_ROOT}/`)
        ? SDCARD_ROOT
        : DEVICE_ROOT
    const result = [root]
    if (path === root) return result
    let accumulated = root
    for (const part of path.slice(root.length).split('/').filter(Boolean)) {
      accumulated += `/${part}`
      // UNC 路径中间层（\server）不是可列目录，跳过避免展开时报错。
      if (accumulated === `${DEVICE_ROOT}/UNC` || /^\/_device\/UNC\/[^/]+$/.test(accumulated)) {
        continue
      }
      result.push(accumulated)
    }
    return result
  }
  const parts = path.split('/').filter(Boolean)
  const result = ['/']
  let accumulated = ''
  for (const part of parts) {
    accumulated += `/${part}`
    result.push(accumulated)
  }
  return result
}

interface TreeNodeProps {
  entry: Entry
  depth: number
  currentPath: string
  expanded: Set<string>
  onToggle: (path: string) => void
  onNavigate: (path: string) => void
  onDropEntries?: DirectoryTreeProps['onDropEntries']
  onDropFiles?: DirectoryTreeProps['onDropFiles']
  onTreeDragOver?: DirectoryTreeProps['onTreeDragOver']
  isNativeDrag?: DirectoryTreeProps['isNativeDrag']
  onContextMenu?: DirectoryTreeProps['onContextMenu']
}

function TreeNode({
  entry,
  depth,
  currentPath,
  expanded,
  onToggle,
  onNavigate,
  onDropEntries,
  onDropFiles,
  onTreeDragOver,
  isNativeDrag,
  onContextMenu,
}: TreeNodeProps) {
  const { t } = useTranslation()
  const isOpen = expanded.has(entry.path)
  const active = currentPath === entry.path
  const rowRef = useRef<HTMLDivElement | null>(null)

  const clearHighlight = () => {
    rowRef.current?.classList.remove('drop-target')
    rowRef.current?.removeAttribute('data-drop-hint')
  }

  const showHighlight = (hint: string) => {
    rowRef.current?.classList.add('drop-target')
    rowRef.current?.setAttribute('data-drop-hint', hint)
  }

  const allowsWrites = isDevicePath(entry.path)
    ? entry.path !== DEVICE_ROOT && entry.path !== SDCARD_ROOT
    : entry.path === '/' || can('upload', entry)

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    const external = types.includes('Files')
    if (!internal && !external) return

    if (internal) {
      const items = getCurrentDragEntries()
      if (!items?.length) return
      const blocked = items.some(
        (item) =>
          item.path === entry.path
          || (item.type === 'directory' && isSameOrInside(entry.path, item.path))
          || dirname(item.path) === entry.path,
      )
      if (blocked) {
        clearHighlight()
        event.dataTransfer.dropEffect = 'none'
        return
      }
    }
    if (!allowsWrites) return

    event.preventDefault()
    event.stopPropagation()
    const copy = event.ctrlKey || event.metaKey
    const native = !internal && Boolean(isNativeDrag?.())
    event.dataTransfer.dropEffect = internal || native ? (copy ? 'copy' : 'move') : 'copy'
    showHighlight(
      internal || native
        ? copy
          ? t('复制到这里')
          : t('移动到这里')
        : t('上传到这里'),
    )
    onTreeDragOver?.()
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget
    if (related instanceof Node && event.currentTarget.contains(related)) return
    clearHighlight()
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    event.preventDefault()
    event.stopPropagation()
    clearHighlight()

    if (internal) {
      const items = resolveDragEntries(
        event.dataTransfer.getData(DRAG_ENTRIES_MIME),
        getCurrentDragEntries() ?? [],
      )
      setCurrentDragEntries(null)
      if (items.length) {
        onDropEntries?.(items, entry, event.ctrlKey || event.metaKey ? 'copy' : 'move')
      }
      return
    }

    const files = Array.from(event.dataTransfer.files)
    setCurrentDragEntries(null)
    if (files.length) onDropFiles?.(files, entry, event.ctrlKey || event.metaKey)
  }

  const { data, isLoading, isError } = useDirectoryListing(entry.path, {
    queryKey: ['tree', entry.path],
    enabled: isOpen,
  })
  const showHiddenFiles = useUiStore((state) => state.showHiddenFiles)
  const children = useMemo(() => {
    const deviceNode = isDevicePath(entry.path)
    const remoteNode = isRemotePath(entry.path)
    return (data?.entries ?? []).filter(
      (child) =>
        child.type === 'directory'
        && (showHiddenFiles || !child.name.startsWith('.'))
        && (deviceNode
          ? isDevicePath(child.path)
          : remoteNode
            ? isRemotePath(child.path)
            : !isDevicePath(child.path) && !isRemotePath(child.path)),
    )
  }, [data?.entries, entry.path, showHiddenFiles])

  return (
    <div className="dragon-tree-node">
      <div
        ref={rowRef}
        className={`dragon-tree-row${active ? ' active' : ''}`}
        style={{ paddingLeft: 6 + depth * 14 }}
        data-drop-path={entry.path}
        data-drop-allowed={allowsWrites ? '1' : '0'}
        onClick={() => onNavigate(entry.path)}
        onContextMenu={(event) => onContextMenu?.(entry, event)}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        role="treeitem"
        aria-expanded={isOpen}
        aria-selected={active}
      >
        <button
          type="button"
          className={`dragon-tree-chevron${isOpen ? ' open' : ''}`}
          aria-label={isOpen ? t('折叠') : t('展开')}
          onClick={(event) => {
            event.stopPropagation()
            onToggle(entry.path)
          }}
        >
          <ChevronRight size={13} />
        </button>
        {isOpen ? (
          <FolderOpen size={15} className="dragon-tree-icon" />
        ) : (
          <Folder size={15} className="dragon-tree-icon" />
        )}
        <span className="dragon-tree-label" title={entry.path}>
          {entry.path === '/' ? t('我的文件') : entry.name}
        </span>
      </div>

      {isOpen && (
        <div className="dragon-tree-children">
          {isLoading && <div className="dragon-tree-hint" style={{ paddingLeft: 27 + depth * 14 }}>{t('加载中…')}</div>}
          {isError && <div className="dragon-tree-hint" style={{ paddingLeft: 27 + depth * 14 }}>{t('读取失败')}</div>}
          {!isLoading && !isError && children.length === 0 && (
            <div className="dragon-tree-hint" style={{ paddingLeft: 27 + depth * 14 }}>{t('空')}</div>
          )}
          {children.map((child) => (
            <TreeNode
              key={child.path}
              entry={child}
              depth={depth + 1}
              currentPath={currentPath}
              expanded={expanded}
              onToggle={onToggle}
              onNavigate={onNavigate}
              onDropEntries={onDropEntries}
              onDropFiles={onDropFiles}
              onTreeDragOver={onTreeDragOver}
              isNativeDrag={isNativeDrag}
              onContextMenu={onContextMenu}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function DirectoryTree({
  currentPath,
  onNavigate,
  onDropEntries,
  onDropFiles,
  onTreeDragOver,
  isNativeDrag,
  onContextMenu,
}: DirectoryTreeProps) {
  const { t } = useTranslation()
  const username = useAuthStore((state) => state.username)
  const loggedIn = useAuthStore((state) => Boolean(state.token))
  const queryClient = useQueryClient()
  const [expanded, setExpanded] = useState<Set<string>>(() => readExpanded(username))

  // 定时查询远程设备在线状态，设备上线/离线后刷新侧栏里的「远程设备」节点。
  useEffect(() => {
    if (!loggedIn) return
    let cancelled = false
    let signature = ''
    const poll = async () => {
      try {
        const devices = await loadRemotePeers(true)
        if (cancelled) return
        const next = devices
          .map(
            (device) =>
              `${device.id}:${device.online ? 1 : 0}:${device.name || ''}:${device.access?.length ?? 0}`,
          )
          .sort()
          .join('|')
        if (signature && next !== signature) {
          void queryClient.invalidateQueries({
            predicate: (query) => {
              const [scope, path] = query.queryKey
              if (typeof path !== 'string' || !isRemotePath(path)) return false
              return scope === 'tree' || (scope === 'dir' && path === REMOTE_ROOT)
            },
          })
        }
        signature = next
      } catch {
        /* 查询失败时等待下次轮询 */
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 4000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [loggedIn, queryClient])

  // 拖拽结束/取消/窗口失焦时统一清理高亮，避免残留。
  useEffect(() => {
    const clear = () => {
      document.querySelectorAll('.dragon-tree-row.drop-target').forEach((row) => {
        row.classList.remove('drop-target')
        row.removeAttribute('data-drop-hint')
      })
    }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
      window.removeEventListener('blur', clear)
    }
  }, [])

  useEffect(() => {
    // 路由跳转后自动展开当前路径的祖先节点。
    // oxlint-disable-next-line react/set-state-in-effect
    setExpanded((previous) => {
      let changed = false
      const next = new Set(previous)
      for (const ancestor of ancestorsOf(currentPath)) {
        if (!next.has(ancestor)) {
          next.add(ancestor)
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [currentPath])

  useEffect(() => {
    try {
      localStorage.setItem(storageKey(username), JSON.stringify([...expanded]))
    } catch {
      /* 存不下时忽略 */
    }
  }, [expanded, username])

  const onToggle = (path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <div className="dragon-tree-scroll" role="tree" aria-label={t('目录树')}>
      <TreeNode
        entry={treeRootEntry(currentPath)}
        depth={0}
        currentPath={currentPath}
        expanded={expanded}
        onToggle={onToggle}
        onNavigate={onNavigate}
        onDropEntries={onDropEntries}
        onDropFiles={onDropFiles}
        onTreeDragOver={onTreeDragOver}
        isNativeDrag={isNativeDrag}
        onContextMenu={onContextMenu}
      />
      {loggedIn && !isRemotePath(currentPath) && (
        <TreeNode
          entry={REMOTE_TREE_ROOT}
          depth={0}
          currentPath={currentPath}
          expanded={expanded}
          onToggle={onToggle}
          onNavigate={onNavigate}
          onDropEntries={onDropEntries}
          onDropFiles={onDropFiles}
          onTreeDragOver={onTreeDragOver}
          isNativeDrag={isNativeDrag}
          onContextMenu={onContextMenu}
        />
      )}
    </div>
  )
}
