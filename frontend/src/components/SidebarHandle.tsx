import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { PanelLeftOpen } from 'lucide-react'

const STORAGE_KEY = 'dragon:sidebar-handle-top'
const MIN_TOP = 8
const MAX_TOP = 92
const DEFAULT_TOP = 80

function clampTop(value: number): number {
  return Math.min(MAX_TOP, Math.max(MIN_TOP, value))
}

// 同一页面里文件视图和对话视图各有一个把手，共享拖动后的高度。
let sharedTop: number | null = null
const listeners = new Set<(value: number) => void>()

function readStoredTop(): number {
  if (sharedTop !== null) return sharedTop
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? Number(raw) : NaN
    sharedTop = Number.isFinite(parsed) ? clampTop(parsed) : DEFAULT_TOP
  } catch {
    sharedTop = DEFAULT_TOP
  }
  return sharedTop
}

function saveTop(value: number) {
  sharedTop = clampTop(value)
  try {
    window.localStorage.setItem(STORAGE_KEY, String(Math.round(sharedTop)))
  } catch {
    // 忽略存储失败，至少当前会话内有效。
  }
  listeners.forEach((listener) => listener(sharedTop as number))
}

interface SidebarHandleProps {
  /** 点击（非拖动）时打开侧边栏。 */
  onOpen: () => void
  /** 未读消息数量；大于 0 时高亮并显示角标。 */
  unread: number
}

/** 移动端左侧栏把手：可点击打开侧边栏，也可上下拖动调整高度。 */
export default function SidebarHandle({ onOpen, unread }: SidebarHandleProps) {
  const { t } = useTranslation()
  const [top, setTop] = useState<number>(() => readStoredTop())
  const [dragging, setDragging] = useState(false)
  const suppressClickRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startY: number
    offsetY: number
    moved: boolean
  } | null>(null)

  useEffect(() => {
    const listener = (value: number) => setTop(value)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      offsetY: event.clientY - (rect.top + rect.height / 2),
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 部分 WebView 不支持捕获，不影响后续拖动。
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved && Math.abs(event.clientY - drag.startY) > 6) {
      drag.moved = true
      setDragging(true)
    }
    if (!drag.moved) return
    const centerY = event.clientY - drag.offsetY
    const height = window.innerHeight || 1
    const next = clampTop((centerY / height) * 100)
    setTop(next)
    saveTop(next)
  }

  const finishDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (drag.moved) {
      suppressClickRef.current = true
    }
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // ignore
    }
  }

  const handleClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    onOpen()
  }

  return (
    <button
      type="button"
      className={`dragon-sidebar-handle${unread > 0 ? ' has-unread' : ''}${dragging ? ' dragging' : ''}`}
      style={{ top: `${top}%` }}
      aria-label={unread > 0 ? t('打开侧边栏（{{count}} 条新消息）', { count: unread }) : t('打开侧边栏')}
      title={unread > 0 ? t('{{count}} 条新消息', { count: unread }) : t('打开侧边栏（可上下拖动）')}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onTouchStart={(event) => event.stopPropagation()}
      onClick={handleClick}
    >
      <PanelLeftOpen size={18} aria-hidden />
      {unread > 0 && (
        <span className="dragon-sidebar-handle-dot">
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </button>
  )
}
