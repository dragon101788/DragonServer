import { useEffect, useRef, useState } from 'react'

export const PULL_THRESHOLD = 48
export const PULL_MAX = 88
export const PULL_VISIBLE = 44
const PULL_MIN_SPIN_MS = 350

export type PullPhase = 'idle' | 'ready' | 'refreshing'

interface UsePullToRefreshOptions {
  /** 下拉松手后写入的时间戳，用来抑制紧跟着的行点击。 */
  suppressClickUntil?: { current: number }
}

interface PullToRefreshState {
  /** 当前下拉位移（已阻尼，0 表示收起）。 */
  pull: number
  dragging: boolean
  refreshing: boolean
  phase: PullPhase
}

/**
 * 给滚动容器加上「顶部下拉刷新」。
 * 触摸事件用原生监听器，才能保证 touchmove 可以 preventDefault 阻止页面回弹。
 */
export function usePullToRefresh(
  scrollRef: { current: HTMLElement | null },
  onRefresh?: () => Promise<unknown> | void,
  options: UsePullToRefreshOptions = {},
): PullToRefreshState {
  const [pull, setPull] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)
  const onRefreshRef = useRef(onRefresh)
  const suppressClickRef = useRef(options.suppressClickUntil)

  useEffect(() => {
    onRefreshRef.current = onRefresh
  }, [onRefresh])

  useEffect(() => {
    suppressClickRef.current = options.suppressClickUntil
  }, [options.suppressClickUntil])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    let startY = 0
    let distance = 0
    let tracking = false
    let frame = 0

    const schedule = (value: number) => {
      distance = value
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        setPull(distance)
      })
    }

    const reset = () => {
      if (frame) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      distance = 0
      setPull(0)
    }

    const onStart = (event: globalThis.TouchEvent) => {
      if (refreshingRef.current || !onRefreshRef.current) return
      if (event.touches.length !== 1 || el.scrollTop > 0) return
      startY = event.touches[0].clientY
      distance = 0
      tracking = true
      setDragging(true)
    }

    const onMove = (event: globalThis.TouchEvent) => {
      if (!tracking) return
      if (refreshingRef.current) {
        tracking = false
        setDragging(false)
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      if (el.scrollTop > 0) {
        // 已经变成正常滚动，交还给浏览器。
        tracking = false
        setDragging(false)
        reset()
        return
      }
      const delta = touch.clientY - startY
      if (delta <= 0) {
        schedule(0)
        return
      }
      if (event.cancelable) event.preventDefault()
      // 阻尼：手指移动的幅度一半映射为位移，并限制最大距离。
      schedule(Math.min(PULL_MAX, delta * 0.5))
    }

    const runRefresh = () => {
      const refresh = onRefreshRef.current
      if (!refresh || refreshingRef.current) return
      refreshingRef.current = true
      setRefreshing(true)
      if (frame) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      distance = PULL_VISIBLE
      setPull(PULL_VISIBLE)
      void (async () => {
        const startedAt = Date.now()
        try {
          await refresh()
        } catch {
          // 刷新失败保留当前内容，错误提示由查询层处理。
        } finally {
          const elapsed = Date.now() - startedAt
          if (elapsed < PULL_MIN_SPIN_MS) {
            await new Promise((resolve) =>
              window.setTimeout(resolve, PULL_MIN_SPIN_MS - elapsed),
            )
          }
          refreshingRef.current = false
          setRefreshing(false)
          reset()
        }
      })()
    }

    const onEnd = () => {
      if (!tracking) return
      tracking = false
      setDragging(false)
      const suppress = suppressClickRef.current
      if (distance > 4 && suppress) {
        // 下拉之后松手不应该同时触发卡片/行的点击。
        suppress.current = Date.now() + 400
      }
      if (distance >= PULL_THRESHOLD) {
        runRefresh()
      } else {
        reset()
      }
    }

    const onCancel = () => {
      if (!tracking) return
      tracking = false
      setDragging(false)
      reset()
    }

    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', onEnd)
    el.addEventListener('touchcancel', onCancel)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onCancel)
    }
  }, [scrollRef])

  return {
    pull,
    dragging,
    refreshing,
    phase: refreshing ? 'refreshing' : pull >= PULL_THRESHOLD ? 'ready' : 'idle',
  }
}
