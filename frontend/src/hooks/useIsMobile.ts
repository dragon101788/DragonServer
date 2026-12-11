import { useEffect, useState } from 'react'

export const MOBILE_QUERY = '(max-width: 991px)'

function read(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia(MOBILE_QUERY).matches
}

/** 小于 992px 视口统一走移动端布局；安卓壳/手机浏览器天然命中。 */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(read)

  useEffect(() => {
    if (!window.matchMedia) return
    const query = window.matchMedia(MOBILE_QUERY)
    const onChange = (event: MediaQueryListEvent) => setMobile(event.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  return mobile
}
