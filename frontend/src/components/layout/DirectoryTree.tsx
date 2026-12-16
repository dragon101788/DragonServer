import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { isDevicePath } from '../../api/device'
import { dirname } from '../../api/webdav'
import type { Entry } from '../../api/types'
import { useAuthStore } from '../../stores/auth'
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
const ROOT: Entry = {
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

  const allowsWrites = entry.path === '/' || can('upload', entry)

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
  const children = useMemo(
    () =>
      (data?.entries ?? []).filter(
        (child) => child.type === 'directory' && !isDevicePath(child.path),
      ),
    [data?.entries],
  )

  return (
    <div className="dragon-tree-node">
      <div
        ref={rowRef}
        className={`dragon-tree-row${active ? ' active' : ''}`}
        style={{ paddingLeft: 6 + depth * 14 }}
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
  const [expanded, setExpanded] = useState<Set<string>>(() => readExpanded(username))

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
        entry={ROOT}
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
    </div>
  )
}
