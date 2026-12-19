import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Music2, Pause, Play, SkipForward, X } from 'lucide-react'
import { useMusicStore } from '../../music/store'

const POSITION_KEY = 'dragon.mini-player.position'
const EDGE_GAP = 8
const DRAG_THRESHOLD = 5

interface Position {
  x: number
  y: number
}

function readStoredPosition(): Position | null {
  try {
    const raw = localStorage.getItem(POSITION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Position>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
    return { x: parsed.x, y: parsed.y }
  } catch {
    return null
  }
}

function storePosition(position: Position) {
  try {
    localStorage.setItem(POSITION_KEY, JSON.stringify(position))
  } catch {
    // 隐私模式下 localStorage 可能不可用，忽略即可。
  }
}

function clampPosition(x: number, y: number, width: number, height: number): Position {
  const maxX = Math.max(EDGE_GAP, window.innerWidth - width - EDGE_GAP)
  const maxY = Math.max(EDGE_GAP, window.innerHeight - height - EDGE_GAP)
  return {
    x: Math.min(Math.max(EDGE_GAP, x), maxX),
    y: Math.min(Math.max(EDGE_GAP, y), maxY),
  }
}

export function MiniPlayer() {
  const { t } = useTranslation()
  const tracks = useMusicStore((state) => state.tracks)
  const index = useMusicStore((state) => state.index)
  const playing = useMusicStore((state) => state.playing)
  const position = useMusicStore((state) => state.position)
  const duration = useMusicStore((state) => state.duration)
  const info = useMusicStore((state) => state.info)
  const setOpen = useMusicStore((state) => state.setOpen)
  const toggle = useMusicStore((state) => state.toggle)
  const next = useMusicStore((state) => state.next)
  const stop = useMusicStore((state) => state.stop)
  const [coverFailed, setCoverFailed] = useState(false)

  const barRef = useRef<HTMLDivElement>(null)
  const [floating, setFloating] = useState<Position | null>(readStoredPosition)
  const floatingRef = useRef(floating)
  floatingRef.current = floating
  const [dragging, setDragging] = useState(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const suppressClickRef = useRef(false)

  const track = tracks[index]
  const trackInfo = track ? info[track.path] : undefined
  const title = trackInfo?.title || track?.title || track?.name || ''
  const artist = trackInfo?.artist || track?.artist || t('未知歌手')
  const coverUrl = trackInfo?.coverUrl || ''
  const percent = duration > 0 ? Math.min(100, (position / duration) * 100) : 0

  useEffect(() => {
    setCoverFailed(false)
  }, [coverUrl])

  const clampToViewport = useCallback((x: number, y: number) => {
    const el = barRef.current
    if (!el) return { x, y }
    return clampPosition(x, y, el.offsetWidth, el.offsetHeight)
  }, [])

  // 旋转屏幕、改变窗口大小后把悬浮条拉回可视范围。
  const hasFloating = floating !== null
  useEffect(() => {
    if (!hasFloating) return
    const handleResize = () => {
      const current = floatingRef.current
      const el = barRef.current
      if (!current || !el) return
      const next = clampPosition(current.x, current.y, el.offsetWidth, el.offsetHeight)
      if (next.x !== current.x || next.y !== current.y) {
        setFloating(next)
        storePosition(next)
      }
    }
    handleResize()
    window.addEventListener('resize', handleResize)
    window.visualViewport?.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
      window.visualViewport?.removeEventListener('resize', handleResize)
    }
  }, [hasFloating])

  useEffect(() => () => dragCleanupRef.current?.(), [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const el = barRef.current
    if (!el) return
    dragCleanupRef.current?.()

    const rect = el.getBoundingClientRect()
    const drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    }

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== drag.pointerId) return
      const dx = moveEvent.clientX - drag.startX
      const dy = moveEvent.clientY - drag.startY
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        drag.moved = true
        setDragging(true)
      }
      moveEvent.preventDefault()
      setFloating(clampToViewport(drag.originX + dx, drag.originY + dy))
    }

    const handleUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== drag.pointerId) return
      cleanup()
      setDragging(false)
      if (drag.moved) {
        // 拖动结束时浏览器可能补发一次 click，拦掉以免误触按钮。
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 300)
        const bar = barRef.current
        if (bar) {
          const next = bar.getBoundingClientRect()
          storePosition({ x: next.left, y: next.top })
        }
      }
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
      dragCleanupRef.current = null
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', handleMove, { passive: false })
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
  }

  const handleClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  if (!track) return null

  const style = floating
    ? { left: floating.x, top: floating.y, bottom: 'auto', transform: 'none' }
    : undefined

  return (
    <div
      ref={barRef}
      className={`dragon-mini-player${dragging ? ' is-dragging' : ''}`}
      style={style}
      role="region"
      aria-label={t('迷你播放器（可拖动）')}
      onPointerDown={handlePointerDown}
      onClickCapture={handleClickCapture}
    >
      <span className="dragon-mini-player-progress" style={{ width: `${percent}%` }} />
      <button
        type="button"
        className="dragon-mini-player-main"
        aria-label={t('打开播放器')}
        onClick={() => setOpen(true)}
      >
        <span className={`dragon-mini-cover${coverUrl && !coverFailed ? '' : ' fallback'}`}>
          {coverUrl && !coverFailed ? (
            <img src={coverUrl} alt="" draggable={false} onError={() => setCoverFailed(true)} />
          ) : (
            <Music2 size={20} />
          )}
        </span>
        <span className="dragon-mini-text">
          <strong title={title}>{title}</strong>
          <small title={artist}>{artist}</small>
        </span>
      </button>
      <div className="dragon-mini-actions">
        <button type="button" aria-label={playing ? t('暂停') : t('播放')} onClick={toggle}>
          {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
        </button>
        <button type="button" aria-label={t('下一曲')} onClick={next}>
          <SkipForward size={19} />
        </button>
        <button type="button" aria-label={t('停止播放')} onClick={stop}>
          <X size={18} />
        </button>
      </div>
    </div>
  )
}
