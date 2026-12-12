import { useEffect, useRef, type ReactNode } from 'react'
import { Dropdown, Input, Spin } from 'antd'
import type { InputRef, MenuProps } from 'antd'
import {
  ArrowLeft,
  House,
  Images,
  LayoutGrid,
  List,
  MessageCircle,
  MoreHorizontal,
  PanelLeft,
  Search,
} from 'lucide-react'
import type { ViewMode } from '../../stores/files'

interface PathBarProps {
  currentPath: string
  canGoBack: boolean
  onBack: () => void
  onNavigate: (path: string) => void
  isMobile: boolean

  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInput: string
  searchActive: boolean
  searchLoading: boolean
  onSearchInput: (value: string) => void
  onSearchSubmit: (term: string) => void

  viewMode: ViewMode
  onViewMode: (mode: ViewMode) => void

  moreMenu: MenuProps
  treeAvailable: boolean
  onToggleTree: () => void
  statusText?: string
}

const VIEW_META: Record<ViewMode, { label: string; icon: ReactNode }> = {
  list: { label: '列表', icon: <List size={16} /> },
  grid: { label: '网格', icon: <LayoutGrid size={16} /> },
  photos: { label: '照片墙', icon: <Images size={16} /> },
  chat: { label: 'AI 对话', icon: <MessageCircle size={16} /> },
}

const VIEW_ORDER: ViewMode[] = ['list', 'grid', 'photos', 'chat']

export function PathBar({
  currentPath,
  canGoBack,
  onBack,
  onNavigate,
  isMobile,
  searchOpen,
  onSearchOpenChange,
  searchInput,
  searchActive,
  searchLoading,
  onSearchInput,
  onSearchSubmit,
  viewMode,
  onViewMode,
  moreMenu,
  treeAvailable,
  onToggleTree,
  statusText,
}: PathBarProps) {
  const inputRef = useRef<InputRef>(null)

  useEffect(() => {
    if (!searchOpen) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  const segments = currentPath.split('/').filter(Boolean)
  const crumbs: { name: string; path: string }[] = []
  let accumulated = ''
  for (const segment of segments) {
    accumulated += `/${segment}`
    crumbs.push({ name: segment, path: accumulated })
  }
  const collapsed = isMobile && crumbs.length > 2
  const visibleCrumbs = collapsed ? [crumbs[0], crumbs[crumbs.length - 1]] : crumbs

  const closeSearch = () => {
    onSearchOpenChange(false)
    onSearchInput('')
  }

  const searchField = (
    <Input
      ref={inputRef}
      className="dragon-pathbar-input"
      value={searchInput}
      allowClear
      placeholder="在当前目录搜索…"
      prefix={<Search size={14} />}
      suffix={searchLoading ? <Spin size="small" /> : undefined}
      onChange={(event) => {
        const value = event.target.value
        onSearchInput(value)
        if (!value) onSearchSubmit('')
      }}
      onPressEnter={() => onSearchSubmit(searchInput.trim())}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          closeSearch()
        }
      }}
      autoFocus={searchOpen}
    />
  )

  if (isMobile && searchOpen) {
    return (
      <header className="dragon-pathbar dragon-pathbar-mobile searching">
        <button
          type="button"
          className="dragon-icon-btn"
          aria-label="关闭搜索"
          onClick={closeSearch}
        >
          <ArrowLeft size={19} />
        </button>
        <div className="dragon-pathbar-search-wrap">{searchField}</div>
      </header>
    )
  }

  const viewMenu: MenuProps = {
    selectable: true,
    selectedKeys: [viewMode],
    items: VIEW_ORDER.map((mode) => ({
      key: mode,
      icon: VIEW_META[mode].icon,
      label: VIEW_META[mode].label,
    })),
    onClick: ({ key }) => onViewMode(key as ViewMode),
  }

  return (
    <header className={`dragon-pathbar${isMobile ? ' dragon-pathbar-mobile' : ''}`}>
      <button
        type="button"
        className="dragon-icon-btn"
        aria-label="返回上级目录"
        disabled={!canGoBack}
        onClick={onBack}
      >
        <ArrowLeft size={isMobile ? 19 : 17} />
      </button>

      <nav className="dragon-crumbs" aria-label="当前路径">
        <button
          type="button"
          className={`dragon-crumb dragon-crumb-home${currentPath === '/' ? ' current' : ''}`}
          aria-label="我的文件"
          title="我的文件"
          onClick={() => onNavigate('/')}
        >
          <House size={15} />
        </button>
        {visibleCrumbs.length > 0 && <span className="dragon-crumb-sep">/</span>}
        {visibleCrumbs.map((crumb, index) => {
          const last = index === visibleCrumbs.length - 1
          const showEllipsis = collapsed && index === 1
          return (
            <span key={crumb.path} className="dragon-crumb-item">
              {showEllipsis && (
                <>
                  <span className="dragon-crumb-ellipsis">…</span>
                  <span className="dragon-crumb-sep">/</span>
                </>
              )}
              {last ? (
                <span className="dragon-crumb current" title={currentPath}>
                  {crumb.name}
                </span>
              ) : (
                <button
                  type="button"
                  className="dragon-crumb"
                  onClick={() => onNavigate(crumb.path)}
                  title={crumb.path}
                >
                  {crumb.name}
                </button>
              )}
              {!last && !showEllipsis && <span className="dragon-crumb-sep">/</span>}
            </span>
          )
        })}
      </nav>

      <div className="dragon-pathbar-spacer" />

      {!isMobile && statusText && (
        <span className="dragon-pathbar-status">{statusText}</span>
      )}

      {treeAvailable && (
        <button
          type="button"
          className="dragon-icon-btn"
          aria-label="目录树"
          onClick={onToggleTree}
        >
          <PanelLeft size={17} />
        </button>
      )}

      {isMobile ? (
        <button
          type="button"
          className={`dragon-icon-btn${searchActive ? ' active' : ''}`}
          aria-label="搜索"
          onClick={() => onSearchOpenChange(true)}
        >
          <Search size={18} />
        </button>
      ) : searchOpen ? (
        <div className="dragon-pathbar-search-wrap">{searchField}</div>
      ) : (
        <button
          type="button"
          className={`dragon-icon-btn${searchActive ? ' active' : ''}`}
          aria-label="搜索"
          onClick={() => onSearchOpenChange(true)}
        >
          <Search size={17} />
        </button>
      )}

      {isMobile ? (
        <Dropdown menu={viewMenu} trigger={['click']} placement="bottomRight">
          <button type="button" className="dragon-icon-btn" aria-label="切换视图">
            {VIEW_META[viewMode].icon}
          </button>
        </Dropdown>
      ) : (
        <div className="dragon-view-switch" role="group" aria-label="切换视图">
          {VIEW_ORDER.map((mode) => (
            <button
              key={mode}
              type="button"
              className={mode === viewMode ? 'active' : ''}
              aria-label={VIEW_META[mode].label}
              aria-pressed={mode === viewMode}
              title={VIEW_META[mode].label}
              onClick={() => onViewMode(mode)}
            >
              {VIEW_META[mode].icon}
            </button>
          ))}
        </div>
      )}

      <Dropdown menu={moreMenu} trigger={['click']} placement="bottomRight">
        <button type="button" className="dragon-icon-btn" aria-label="更多">
          <MoreHorizontal size={18} />
        </button>
      </Dropdown>
    </header>
  )
}
