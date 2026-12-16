import { useEffect, useRef } from 'react'

/**
 * 打开预览层（灯箱、视频、文档等）时压入一条历史记录，
 * 让移动端返回手势 / 浏览器返回键优先关闭预览，而不是离开当前分享页。
 */
export function useOverlayBack(open: boolean, onClose: () => void) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const pushedRef = useRef<string | null>(null)

  useEffect(() => {
    if (!open) return
    const id = `ov-${Date.now()}-${Math.random().toString(36).slice(2)}`
    pushedRef.current = id
    try {
      const state = { ...((window.history.state as Record<string, unknown> | null) || {}), __shareOverlay: id }
      window.history.pushState(state, '', window.location.href)
    } catch {
      /* 忽略不支持 history 的环境 */
    }
    const onPop = () => {
      if (pushedRef.current !== id) return
      pushedRef.current = null
      closeRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      if (pushedRef.current === id) {
        pushedRef.current = null
        try {
          window.history.back()
        } catch {
          /* ignore */
        }
      }
    }
  }, [open])
}
