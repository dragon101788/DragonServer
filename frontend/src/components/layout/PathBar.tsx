import { useEffect, useRef, useState } from 'react'
import { Dropdown, Input, Popover, Spin } from 'antd'
import type { InputRef, MenuProps } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeft,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Cloud,
  HardDrive,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Search,
  Share2,
  Smartphone,
} from 'lucide-react'
import {
  DEVICE_ROOT,
  SDCARD_ROOT,
  deviceVolumeLabel,
  isDesktopLocalDevice,
  isDevicePath,
} from '../../api/device'
import { REMOTE_ROOT, isRemotePath, remoteCrumbLabel } from '../../api/remote'
import type { ViewMode } from '../../stores/files'
import { SourceSwitcher } from './SourceSwitcher'
import { FILE_VIEW_ORDER, VIEW_META, VIEW_ORDER } from './viewMeta'

interface PathBarProps {
  currentPath: string
  canGoBack: boolean
  onBack: () => void
  onNavigate: (path: string) => void
  isMobile: boolean
  /** 根目录按钮目标；离线本机模式指向 /_device。 */
  homePath?: string
  /** 打开「设备互联」设置面板。 */
  onOpenP2PSettings?: () => void
  /** Windows 地址栏：把用户输入的路径转成可导航路径。 */
  resolvePathInput?: (raw: string) => string | null

  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInput: string
  searchActive: boolean
  searchLoading: boolean
  onSearchInput: (value: string) => void
  onSearchSubmit: (term: string) => void
  /** 输入框占位文案；不传时使用「在当前目录搜索…」。 */
  searchPlaceholder?: string
  /** 搜索命中信息（如 1/5、无匹配），显示在翻页按钮前。 */
  searchResultText?: string
  onSearchPrev?: () => void
  onSearchNext?: () => void

  viewMode: ViewMode
  onViewMode: (mode: ViewMode) => void
  selectMode: boolean
  onToggleSelectMode: () => void
  /** 是否显示 header 左侧的多选切换按钮（默认显示）。 */
  showSelectToggle?: boolean

  moreMenu: MenuProps
  /** 移动端点击「更多」时交给底部面板，避免二级菜单在窄屏上溢出。 */
  onMoreClick?: () => void
  treeAvailable: boolean
  /** 桌面端目录树当前是否展开；用于按钮选中态与提示文案。 */
  treeVisible?: boolean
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
  onOpenP2PSettings,
  resolvePathInput,
  searchOpen,
  onSearchOpenChange,
  searchInput,
  searchActive,
  searchLoading,
  onSearchInput,
  onSearchSubmit,
  searchPlaceholder,
  searchResultText,
  onSearchPrev,
  onSearchNext,
  viewMode,
  onViewMode,
  selectMode,
  onToggleSelectMode,
  showSelectToggle = true,
  moreMenu,
  onMoreClick,
  treeAvailable,
  treeVisible = false,
  onToggleTree,
  statusText,
}: PathBarProps) {
  const { t } = useTranslation()
  const inputRef = useRef<InputRef>(null)
  const crumbsRef = useRef<HTMLElement>(null)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [sourceOpen, setSourceOpen] = useState(false)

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

  // 根入口按来源显示：本机存储 / 云盘 / 远程设备，点击图标打开来源切换面板。
  const deviceSource = isDevicePath(currentPath)
  const remoteSource = isRemotePath(currentPath)
  const desktopLocal = isDesktopLocalDevice()
  const rootLabel = remoteSource
    ? t('远程设备')
    : deviceSource
      ? (desktopLocal ? t('此电脑') : t('本机存储'))
      : t('云盘')
  const rootTitle = `${rootLabel} · ${t('切换位置')}`
  const rootNavTitle = remoteSource
    ? t('回到远程设备列表')
    : deviceSource
      ? (desktopLocal ? t('回到此电脑') : t('回到本机存储根目录'))
      : t('回到云盘根目录')
  const rootIcon = remoteSource ? (
    <Share2 size={isMobile ? 16 : 15} />
  ) : deviceSource ? (
    desktopLocal ? <HardDrive size={isMobile ? 16 : 15} /> : <Smartphone size={isMobile ? 16 : 15} />
  ) : (
    <Cloud size={isMobile ? 16 : 15} />
  )

  const pickSource = (path: string) => {
    setSourceOpen(false)
    onNavigate(path)
  }

  const segments = currentPath.split('/').filter(Boolean)
  const crumbs: { name: string; path: string }[] = []
  if (remoteSource) {
    let accumulated = REMOTE_ROOT
    for (const segment of segments.slice(1)) {
      accumulated += `/${segment}`
      crumbs.push({ name: remoteCrumbLabel(segment), path: accumulated })
    }
  } else if (deviceSource) {
    if (segments[0] === '_sdcard') {
      const volume = segments[1]
      if (volume) {
        const volumePath = `${SDCARD_ROOT}/${volume}`
        crumbs.push({
          name: t('SD 卡 · {{name}}', { name: deviceVolumeLabel(volume) }),
          path: volumePath,
        })
        let accumulated = volumePath
        for (const segment of segments.slice(2)) {
          accumulated += `/${segment}`
          crumbs.push({ name: segment, path: accumulated })
        }
      } else {
        crumbs.push({ name: t('SD 卡'), path: SDCARD_ROOT })
      }
    } else {
      let accumulated = DEVICE_ROOT
      for (const segment of segments.slice(1)) {
        accumulated += `/${segment}`
        crumbs.push({ name: segment, path: accumulated })
      }
    }
  } else {
    let accumulated = ''
    for (const segment of segments) {
      accumulated += `/${segment}`
      crumbs.push({ name: segment, path: accumulated })
    }
  }

  const startEditPath = () => {
    let draft = currentPath === DEVICE_ROOT ? '' : currentPath.slice(DEVICE_ROOT.length + 1)
    if (draft.startsWith('UNC/')) {
      draft = `\\\\${draft.slice(4).replace(/\//g, '\\')}`
    } else {
      draft = draft.replace(/\//g, '\\')
    }
    setPathDraft(draft)
    setEditingPath(true)
  }

  const submitPath = () => {
    const target = resolvePathInput?.(pathDraft)
    setEditingPath(false)
    if (target) onNavigate(target)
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
      placeholder={searchPlaceholder || t('在当前目录搜索…')}
      prefix={<Search size={14} />}
      suffix={
        searchLoading ? (
          <Spin size="small" />
        ) : onSearchPrev || onSearchNext ? (
          <span className="dragon-pathbar-search-nav">
            {searchResultText && (
              <span className="dragon-pathbar-search-count">{searchResultText}</span>
            )}
            {onSearchPrev && (
              <button
                type="button"
                className="dragon-pathbar-search-btn"
                aria-label={t('上一个匹配')}
                title={t('上一个匹配')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onSearchPrev}
              >
                <ChevronUp size={14} />
              </button>
            )}
            {onSearchNext && (
              <button
                type="button"
                className="dragon-pathbar-search-btn"
                aria-label={t('下一个匹配')}
                title={t('下一个匹配')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onSearchNext}
              >
                <ChevronDown size={14} />
              </button>
            )}
          </span>
        ) : undefined
      }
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
          aria-label={t('关闭搜索')}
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
        aria-label={t('返回上级目录')}
        disabled={!canGoBack}
        onClick={onBack}
      >
        <ArrowLeft size={isMobile ? 19 : 17} />
      </button>

      {editingPath && !isMobile ? (
        <Input
          className="dragon-pathbar-input"
          style={{ flex: 1, minWidth: 120 }}
          value={pathDraft}
          placeholder={t('输入路径，例如 D:\\work')}
          autoFocus
          onChange={(event) => setPathDraft(event.target.value)}
          onPressEnter={submitPath}
          onBlur={() => setEditingPath(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              setEditingPath(false)
            }
          }}
        />
      ) : (
      <nav className="dragon-crumbs" aria-label={t('当前路径')} ref={crumbsRef}>
        <Popover
          open={sourceOpen}
          onOpenChange={setSourceOpen}
          trigger="click"
          placement="bottomLeft"
          arrow={false}
          styles={{ content: { padding: 8 } }}
          content={(
            <SourceSwitcher
              currentPath={currentPath}
              active={sourceOpen}
              onPick={pickSource}
              onOpenSettings={
                onOpenP2PSettings
                  ? () => {
                      setSourceOpen(false)
                      onOpenP2PSettings()
                    }
                  : undefined
              }
            />
          )}
        >
          <button
            type="button"
            className={`dragon-crumb dragon-crumb-home${currentPath === homePath ? ' current' : ''}${sourceOpen ? ' open' : ''}`}
            aria-label={rootTitle}
            aria-haspopup="menu"
            aria-expanded={sourceOpen}
            title={rootTitle}
          >
            {rootIcon}
            <ChevronDown size={11} className="dragon-crumb-caret" />
          </button>
        </Popover>
        {crumbs.length > 0 && (
          <button
            type="button"
            className="dragon-crumb dragon-crumb-root-slash"
            aria-label={rootNavTitle}
            title={rootNavTitle}
            onClick={() => onNavigate(homePath)}
          >
            /
          </button>
        )}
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
      )}

      <div className="dragon-pathbar-spacer" />

      {!isMobile && statusText && (
        <span className="dragon-pathbar-status">{statusText}</span>
      )}

      {treeAvailable && (
        <button
          type="button"
          className={`dragon-icon-btn${treeVisible ? ' active' : ''}`}
          aria-label={treeVisible ? t('隐藏目录树') : t('显示目录树')}
          aria-pressed={treeVisible}
          title={treeVisible ? t('隐藏目录树（Ctrl+B）') : t('显示目录树（Ctrl+B）')}
          onClick={onToggleTree}
        >
          <PanelLeft size={17} />
        </button>
      )}

      {!isMobile && deviceSource && desktopLocal && resolvePathInput && !editingPath && (
        <button
          type="button"
          className="dragon-icon-btn"
          aria-label={t('输入路径')}
          title={t('输入路径')}
          onClick={startEditPath}
        >
          <Pencil size={15} />
        </button>
      )}

      {isMobile && viewMode !== 'chat' ? (
        <button
          type="button"
          className="dragon-icon-btn"
          aria-label={t('切换视图')}
          title={`${t('切换视图')}：${t(VIEW_META[viewMode].label)}`}
          onClick={() => {
            const index = FILE_VIEW_ORDER.indexOf(viewMode)
            onViewMode(FILE_VIEW_ORDER[(index + 1) % FILE_VIEW_ORDER.length])
          }}
        >
          {VIEW_META[viewMode].icon}
        </button>
      ) : null}

      {isMobile ? (
        <button
          type="button"
          className={`dragon-icon-btn${searchActive ? ' active' : ''}`}
          aria-label={t('搜索')}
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
          aria-label={t('搜索')}
          onClick={() => onSearchOpenChange(true)}
        >
          <Search size={17} />
        </button>
      )}

      {!isMobile && (
        <div className="dragon-view-switch" role="group" aria-label={t('切换视图')}>
          {VIEW_ORDER.map((mode) => (
            <button
              key={mode}
              type="button"
              className={mode === viewMode ? 'active' : ''}
              aria-label={t(VIEW_META[mode].label)}
              aria-pressed={mode === viewMode}
              title={t(VIEW_META[mode].label)}
              onClick={() => onViewMode(mode)}
            >
              {VIEW_META[mode].icon}
            </button>
          ))}
        </div>
      )}

      {!isMobile && showSelectToggle && (
        <button
          type="button"
          className={`dragon-icon-btn${selectMode ? ' active' : ''}`}
          aria-label={selectMode ? t('退出多选') : t('多选')}
          aria-pressed={selectMode}
          title={selectMode ? t('退出多选') : t('多选')}
          onClick={onToggleSelectMode}
        >
          <CheckSquare size={17} />
        </button>
      )}

      {isMobile && onMoreClick ? (
        <button type="button" className="dragon-icon-btn" aria-label={t('更多')} onClick={onMoreClick}>
          <MoreHorizontal size={18} />
        </button>
      ) : (
        <Dropdown menu={moreMenu} trigger={['click']} placement="bottomRight">
          <button type="button" className="dragon-icon-btn" aria-label={t('更多')}>
            <MoreHorizontal size={18} />
          </button>
        </Dropdown>
      )}
    </header>
  )
}
