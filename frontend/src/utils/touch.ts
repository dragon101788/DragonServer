import type { MouseEvent as ReactMouseEvent } from 'react'

/**
 * 判断一次 contextmenu 是否由触摸长按触发。
 * Chrome/Android WebView 会带上 sourceCapabilities.firesTouchEvents。
 */
export function isTouchContextMenu(event: ReactMouseEvent<HTMLElement>): boolean {
  const native = event.nativeEvent as
    | (Event & {
        sourceCapabilities?: { firesTouchEvents?: boolean }
        pointerType?: string
      })
    | undefined
  if (native?.sourceCapabilities?.firesTouchEvents) return true
  return native?.pointerType === 'touch'
}
