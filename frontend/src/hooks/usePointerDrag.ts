import {
  useCallback,
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { dirname } from '../api/webdav'
import { isSameOrInside } from '../utils/paths'

export interface PointerDragOptions<T> {
  /** 拖拽容器（卡片所在的可滚动区域），用于高亮拖拽源和捕获指针。 */
  containerRef: { current: HTMLElement | null }
  /** 当前目录条目，用于按 data-path 反查文件夹目标。 */
  items: T[]
  selectedKeys: ReadonlySet<string>
  getKey: (item: T) => string
  getName: (item: T) => string
  isFolder: (item: T) => boolean
  /** 当前视图的卡片选择器（网格 / 照片墙 / 列表行）。 */
  cardSelector: string
  /** 覆盖默认的交互元素选择器（这些元素上按下鼠标不触发拖拽）。 */
  interactiveSelector?: string
  /** 返回 true 的条目由指针拖拽接管（窗口内松手走站内放置）。 */
  isPointerDragItems?: (items: T[]) => boolean
  /** 指针移出窗口：交给桌面客户端下载并发起原生拖出。 */
  onPointerDragOut?: (items: T[]) => void
  /** 指针出窗后、准备完成前松手/取消：中断原生拖出下载。 */
  onPointerDragOutCancel?: () => void
  /** 窗口内松手到文件夹卡片：站内移动/复制。 */
  onDropEntries?: (items: T[], folder: T, mode: 'move' | 'copy') => void
  /** 窗口内松手到目录树节点：按目标路径移动/复制。 */
  onDropToPath?: (items: T[], targetPath: string, mode: 'move' | 'copy') => void
  hintMove: string
  hintCopy: string
  countLabel: (count: number) => string
}

export interface PointerDragController<T> {
  handlePointerDown: (item: T, event: ReactPointerEvent<HTMLElement>) => void
  stopPointerDrag: () => void
}

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, [role="menu"], .dragon-card-check, .dragon-photo-check, .dragon-photo-actions'

// 拖拽结束后的 click 兜底抑制：松手落在同一张卡片上时浏览器仍会派发 click，
// 避免刚拖完就误触发打开/选择。
function suppressNextClick(): void {
  const suppress = (event: MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
  }
  window.addEventListener('click', suppress, true)
  window.setTimeout(() => window.removeEventListener('click', suppress, true), 0)
}

/**
 * 桌面端云盘文件的指针拖拽：
 * - 窗口内松手走站内移动/复制（不下载、不弹进度条）；
 * - 指针移出窗口才交给原生拖出（下载 + 进度条 + 系统拖拽）；
 * - 出窗后松手立即取消下载。
 * 网格与照片墙共用同一套逻辑。
 */
export function usePointerDrag<T>(options: PointerDragOptions<T>): PointerDragController<T> {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const stopRef = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      stopRef.current?.()
    },
    [],
  )

  const handlePointerDown = useCallback(
    (item: T, event: ReactPointerEvent<HTMLElement>) => {
      const opts = optionsRef.current
      if (!opts.isPointerDragItems || event.pointerType !== 'mouse' || event.button !== 0) return
      const target = event.target
      if (
        target instanceof Element
        && target.closest(opts.interactiveSelector ?? INTERACTIVE_SELECTOR)
      ) {
        return
      }

      const key = opts.getKey(item)
      const items = opts.selectedKeys.has(key)
        ? opts.items.filter((entry) => opts.selectedKeys.has(opts.getKey(entry)))
        : [item]
      if (!items.length || !opts.isPointerDragItems(items)) return

      stopRef.current?.()

      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId
      let active = false
      let committedOut = false
      let ghost: HTMLDivElement | null = null
      let captureContainer: HTMLElement | null = null
      let dropEl: HTMLElement | null = null
      let dropEntry: T | null = null
      let dropPath = ''
      let dropHint = ''

      const clearTarget = () => {
        if (dropEl) {
          dropEl.classList.remove('drop-target')
          dropEl.removeAttribute('data-drop-hint')
        }
        dropEl = null
        dropEntry = null
        dropPath = ''
        dropHint = ''
      }

      const clearSource = () => {
        opts.containerRef.current
          ?.querySelectorAll<HTMLElement>(`${opts.cardSelector}.drag-source`)
          .forEach((card) => card.classList.remove('drag-source'))
      }

      const markTarget = (el: HTMLElement, hint: string) => {
        if (dropEl && dropEl !== el) {
          dropEl.classList.remove('drop-target')
          dropEl.removeAttribute('data-drop-hint')
        }
        dropEl = el
        if (!el.classList.contains('drop-target')) el.classList.add('drop-target')
        if (dropHint !== hint || el.getAttribute('data-drop-hint') !== hint) {
          dropHint = hint
          el.setAttribute('data-drop-hint', hint)
        }
      }

      const isBlocked = (targetPath: string) =>
        items.some((entry) => {
          const itemPath = opts.getKey(entry)
          return (
            itemPath === targetPath
            || (opts.isFolder(entry) && isSameOrInside(targetPath, itemPath))
            || dirname(itemPath) === targetPath
          )
        })

      const resolveTarget = (
        x: number,
        y: number,
      ): { el: HTMLElement; entry: T | null; path: string } | null => {
        const hit = document.elementFromPoint(x, y)
        if (!(hit instanceof Element)) return null
        const card = hit.closest<HTMLElement>(opts.cardSelector)
        if (card) {
          const path = card.dataset.path || ''
          const folder = opts.items.find((entry) => opts.getKey(entry) === path)
          if (!folder || !opts.isFolder(folder)) return null
          if (isBlocked(path)) return null
          return { el: card, entry: folder, path }
        }
        const row = hit.closest<HTMLElement>('.dragon-tree-row[data-drop-path]')
        if (row) {
          if (row.dataset.dropAllowed !== '1') return null
          const path = row.dataset.dropPath || ''
          if (!path || isBlocked(path)) return null
          return { el: row, entry: null, path }
        }
        return null
      }

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onCancel, true)
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('blur', onBlur)
        try {
          if (captureContainer?.hasPointerCapture?.(pointerId)) {
            captureContainer.releasePointerCapture(pointerId)
          }
        } catch {
          /* 已经释放 */
        }
        captureContainer = null
        if (ghost) {
          ghost.remove()
          ghost = null
        }
        clearTarget()
        clearSource()
        document.body.classList.remove('dragon-pointer-dragging')
        if (stopRef.current === cleanup) stopRef.current = null
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return
        const x = moveEvent.clientX
        const y = moveEvent.clientY
        if (!active) {
          if (Math.hypot(x - startX, y - startY) < 5) return
          active = true
          const container = opts.containerRef.current
          if (container) {
            try {
              // 捕获指针，指针移出窗口后仍能收到 move/up。
              container.setPointerCapture(pointerId)
              captureContainer = container
            } catch {
              /* 个别环境不支持指针捕获 */
            }
          }
          container
            ?.querySelectorAll<HTMLElement>(`${opts.cardSelector}[data-path]`)
            .forEach((card) => {
              if (items.some((entry) => opts.getKey(entry) === card.dataset.path)) {
                card.classList.add('drag-source')
              }
            })
          ghost = document.createElement('div')
          ghost.className = 'dragon-drag-ghost dragon-drag-ghost-pointer'
          ghost.textContent =
            items.length > 1 ? opts.countLabel(items.length) : opts.getName(item)
          document.body.appendChild(ghost)
          document.body.classList.add('dragon-pointer-dragging')
        }

        const inside = x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight
        if (!inside) {
          if (committedOut) return
          committedOut = true
          if (ghost) {
            ghost.remove()
            ghost = null
          }
          clearTarget()
          clearSource()
          document.body.classList.remove('dragon-pointer-dragging')
          opts.onPointerDragOut?.(items)
          return
        }
        if (committedOut) return

        if (ghost) {
          ghost.style.left = `${x}px`
          ghost.style.top = `${y}px`
        }
        const hit = resolveTarget(x, y)
        if (!hit) {
          clearTarget()
          return
        }
        const copy = moveEvent.ctrlKey || moveEvent.metaKey
        dropEntry = hit.entry
        dropPath = hit.path
        markTarget(hit.el, copy ? opts.hintCopy : opts.hintMove)
      }

      const onUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return
        if (committedOut) {
          cleanup()
          opts.onPointerDragOutCancel?.()
          return
        }
        if (!active) {
          cleanup()
          return
        }
        const copy = upEvent.ctrlKey || upEvent.metaKey
        const targetEntry = dropEntry
        const targetPath = dropPath
        const hadTarget = Boolean(dropEl)
        cleanup()
        suppressNextClick()
        if (!hadTarget) return
        if (targetEntry) {
          opts.onDropEntries?.(items, targetEntry, copy ? 'copy' : 'move')
        } else if (targetPath) {
          opts.onDropToPath?.(items, targetPath, copy ? 'copy' : 'move')
        }
      }

      const onCancel = () => {
        const wasOut = committedOut
        cleanup()
        if (wasOut) opts.onPointerDragOutCancel?.()
      }

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== 'Escape') return
        keyEvent.preventDefault()
        onCancel()
      }

      const onBlur = () => {
        onCancel()
      }

      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('blur', onBlur)
      stopRef.current = cleanup
    },
    [],
  )

  const stopPointerDrag = useCallback(() => {
    stopRef.current?.()
  }, [])

  return { handlePointerDown, stopPointerDrag }
}
