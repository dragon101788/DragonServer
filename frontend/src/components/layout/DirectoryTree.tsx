import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { isDevicePath } from '../../api/device'
import { listDirectory } from '../../api/webdav'
import type { Entry } from '../../api/types'
import { useAuthStore } from '../../stores/auth'

interface DirectoryTreeProps {
  currentPath: string
  onNavigate: (path: string) => void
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
}

function TreeNode({
  entry,
  depth,
  currentPath,
  expanded,
  onToggle,
  onNavigate,
}: TreeNodeProps) {
  const { t } = useTranslation()
  const isOpen = expanded.has(entry.path)
  const active = currentPath === entry.path
  const { data, isLoading, isError } = useQuery({
    queryKey: ['tree', entry.path],
    queryFn: ({ signal }) => listDirectory(entry.path, signal),
    enabled: isOpen,
    staleTime: 60_000,
    retry: 0,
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
        className={`dragon-tree-row${active ? ' active' : ''}`}
        style={{ paddingLeft: 6 + depth * 14 }}
        onClick={() => onNavigate(entry.path)}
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
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function DirectoryTree({ currentPath, onNavigate }: DirectoryTreeProps) {
  const { t } = useTranslation()
  const username = useAuthStore((state) => state.username)
  const [expanded, setExpanded] = useState<Set<string>>(() => readExpanded(username))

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
      />
    </div>
  )
}
