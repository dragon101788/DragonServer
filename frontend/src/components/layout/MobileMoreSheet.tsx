import type { ReactNode } from 'react'
import { Drawer } from 'antd'
import type { MenuProps } from 'antd'
import { ArrowDown, ArrowUp, Check, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SortKey } from '../../stores/files'

type MenuItem = NonNullable<NonNullable<MenuProps['items']>[number]>

function entryIcon(item: MenuItem): ReactNode {
  return 'icon' in item ? item.icon : null
}

/** 顶部快捷操作，用四宫格展示。 */
const QUICK_KEYS = new Set(['upload', 'upload-folder', 'new-folder', 'paste'])
const SORT_KEY_MAP: Record<string, SortKey> = {
  'sort-name': 'name',
  'sort-modified': 'modified',
  'sort-size': 'size',
}

function entryKey(item: MenuItem): string {
  return item && 'key' in item && item.key != null ? String(item.key) : ''
}

interface MobileMoreSheetProps {
  open: boolean
  onClose: () => void
  /** 复用桌面端菜单项，保证两端动作、图标与禁用状态一致。 */
  items: MenuProps['items']
  sortKey: SortKey
  sortAsc: boolean
  onSortKey: (key: SortKey) => void
  onToggleSortAsc: () => void
  onAction: (key: string) => void
}

/**
 * 移动端「更多」底部面板：把桌面的二级「排序」菜单摊平成可点选的分段控件，
 * 避免在窄屏上二级菜单向右溢出被裁切；整个面板可滚动并避开底部安全区。
 */
export function MobileMoreSheet({
  open,
  onClose,
  items,
  sortKey,
  sortAsc,
  onSortKey,
  onToggleSortAsc,
  onAction,
}: MobileMoreSheetProps) {
  const { t } = useTranslation()
  const run = (key: string) => {
    if (!key) return
    onClose()
    onAction(key)
  }

  const renderGrid = (entries: MenuItem[], blockKey: string) => (
    <div className="dragon-more-grid" key={blockKey}>
      {entries.map((item, index) => {
        if (!item || !('label' in item)) return null
        const key = entryKey(item)
        const disabled = Boolean('disabled' in item && item.disabled)
        return (
          <button
            key={key || index}
            type="button"
            className="dragon-more-grid-item"
            disabled={disabled}
            onClick={() => {
              if (!disabled) run(key)
            }}
          >
            <span className="dragon-more-grid-icon">{entryIcon(item)}</span>
            <span className="dragon-more-grid-label">{item.label}</span>
          </button>
        )
      })}
    </div>
  )

  const renderRow = (item: MenuItem, index: number) => {
    if (!item || !('label' in item)) return null
    const key = entryKey(item)
    const disabled = Boolean('disabled' in item && item.disabled)
    return (
      <button
        key={key || index}
        type="button"
        className="dragon-more-row"
        disabled={disabled}
        onClick={() => {
          if (!disabled) run(key)
        }}
      >
        <span className="dragon-more-row-icon">{entryIcon(item)}</span>
        <span className="dragon-more-row-label">{item.label}</span>
      </button>
    )
  }

  const renderSort = (item: MenuItem) => {
    const children = 'children' in item && item.children ? item.children : []
    const options = children.filter(
      (child): child is MenuItem =>
        Boolean(child && child.type !== 'divider' && SORT_KEY_MAP[entryKey(child)]),
    )
    return (
      <div className="dragon-more-sort" key="sort">
        <div className="dragon-more-title">{'label' in item ? item.label : t('排序')}</div>
        <div className="dragon-more-chips">
          {options.map((option) => {
            const key = entryKey(option)
            const value = SORT_KEY_MAP[key]
            const active = value === sortKey
            const label = 'label' in option ? option.label : ''
            return (
              <button
                key={key}
                type="button"
                className={`dragon-more-chip${active ? ' active' : ''}`}
                aria-pressed={active}
                onClick={() => onSortKey(value)}
              >
                {typeof label === 'string' ? label.replace(/\s*✓$/, '') : label}
                {active && <Check size={13} />}
              </button>
            )
          })}
          <button
            type="button"
            className="dragon-more-chip dragon-more-dir"
            onClick={onToggleSortAsc}
          >
            {sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
            {sortAsc ? t('升序') : t('降序')}
          </button>
        </div>
      </div>
    )
  }

  const blocks: ReactNode[] = []
  let pendingQuick: MenuItem[] = []
  let blockIndex = 0
  const flushQuick = () => {
    if (!pendingQuick.length) return
    blocks.push(renderGrid(pendingQuick, `grid-${blockIndex++}`))
    pendingQuick = []
  }

  for (const item of items ?? []) {
    if (!item) continue
    if (item.type === 'divider') {
      flushQuick()
      blocks.push(<div className="dragon-more-sep" key={`sep-${blockIndex++}`} role="separator" />)
      continue
    }

    const key = entryKey(item)
    if (QUICK_KEYS.has(key)) {
      pendingQuick.push(item)
      continue
    }

    flushQuick()
    if ('children' in item && item.children) {
      blocks.push(renderSort(item))
    } else {
      blocks.push(renderRow(item, blockIndex++))
    }
  }
  flushQuick()

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="bottom"
      height="auto"
      closable={false}
      rootClassName="dragon-more-drawer"
      styles={{ body: { padding: 0 } }}
    >
      <div className="dragon-more-sheet">
        <span className="dragon-more-sheet-grip" aria-hidden />
        <div className="dragon-more-sheet-head">
          <span className="dragon-more-sheet-title">{t('更多')}</span>
          <button type="button" className="dragon-more-sheet-close" aria-label={t('关闭')} onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="dragon-more-sheet-body">{blocks}</div>
      </div>
    </Drawer>
  )
}
