import { useEffect, useRef } from 'react'
import { Dropdown, Input, Spin } from 'antd'
import type { InputRef, MenuProps } from 'antd'
import {
  ArrowLeft,
  CheckSquare,
  House,
  MoreHorizontal,
  PanelLeft,
  Search,
} from 'lucide-react'
import { deviceCrumbLabel, isDevicePath } from '../../api/device'
import type { ViewMode } from '../../stores/files'
import { VIEW_META, VIEW_ORDER } from './viewMeta'

interface PathBarProps {
  currentPath: string
  canGoBack: boolean
  onBack: () => void
  onNavigate: (path: string) => void
  isMobile: boolean
  /** 首页按钮目标；离线本机模式指向 /_device。 */
  homePath?: string
  homeLabel?: string

  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInput: string
  searchActive: boolean
  searchLoading: boolean
  onSearchInput: (value: string) => void
  onSearchSubmit: (term: string) => void

  viewMode: ViewMode
  onViewMode: (mode: ViewMode) => void
  selectMode: boolean
  onToggleSelectMode: () => void

  moreMenu: MenuProps
  treeAvailable: boolean
  onToggleTree: () => void
  statusText?: string
}

export function PathBar({
  currentPath,
  canGoBack,
  onBack,
  onNavigate,
  isMobile,
  homePath = '/',
  homeLabel = '我的文件',
  searchOpen,
  onSearchOpenChange,
  searchInput,
  searchActive,
  searchLoading,
  onSearchInput,
  onSearchSubmit,
  viewMode,
  onViewMode,
  selectMode,
  onToggleSelectMode,
  moreMenu,
  treeAvailable,
  onToggleTree,
  statusText,
}: PathBarProps) {
  const inputRef = useRef<InputRef>(null)
  const crumbsRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!searchOpen) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  // 移动端面包屑可横向滚动，切目录后自动滚到最右侧（当前目录）。
  useEffect(() => {
    if (!isMobile) return
    const element = crumbsRef.current
    if (!element) return
    element.scrollLeft = element.scrollWidth
  }, [currentPath, isMobile])

  const segments = currentPath.split('/').filter(Boolean)
  const crumbs: { name: string; path: string }[] = []
  let accumulated = ''
  for (const segment of segments) {
    accumulated += `/${segment}`
    crumbs.push({
      name: isDevicePath(accumulated) ? deviceCrumbLabel(segment, accumulated) : segment,
      path: accumulated,
    })
  }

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

      <nav className="dragon-crumbs" aria-label="当前路径" ref={crumbsRef}>
        <button
          type="button"
          className={`dragon-crumb dragon-crumb-home${currentPath === homePath ? ' current' : ''}`}
          aria-label={homeLabel}
          title={homeLabel}
          onClick={() => onNavigate(homePath)}
        >
          <House size={15} />
        </button>
        {crumbs.length > 0 && <span className="dragon-crumb-sep">/</span>}
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1
          return (
            <span key={crumb.path} className="dragon-crumb-item">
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
              {!last && <span className="dragon-crumb-sep">/</span>}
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

      {!isMobile && (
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

      {!isMobile && (
        <button
          type="button"
          className={`dragon-icon-btn${selectMode ? ' active' : ''}`}
          aria-label={selectMode ? '退出多选' : '多选'}
          aria-pressed={selectMode}
          title={selectMode ? '退出多选' : '多选'}
          onClick={onToggleSelectMode}
        >
          <CheckSquare size={17} />
        </button>
      )}

      <Dropdown menu={moreMenu} trigger={['click']} placement="bottomRight">
        <button type="button" className="dragon-icon-btn" aria-label="更多">
          <MoreHorizontal size={18} />
        </button>
      </Dropdown>
    </header>
  )
}
