import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Minus, Square, X } from 'lucide-react'
import { isFramelessDesktopWindow } from '../../utils/childWindows'

/** 主窗口/无边框子窗口自绘标题栏按钮是否可用（旧版客户端或原生边框子窗口不显示）。 */
export function hasDesktopWindowControls(): boolean {
  return Boolean(
    typeof window !== 'undefined'
    && window.dragonDesktop?.isDesktop
    && typeof window.dragonDesktop?.minimizeWindow === 'function'
    && isFramelessDesktopWindow(),
  )
}

/** 固定在顶部右侧的最小化 / 最大化 / 关闭按钮，与 36px 路径栏同一行。 */
export default function DesktopWindowControls() {
  const { t } = useTranslation()
  const [maximized, setMaximized] = useState(() => {
    try {
      return Boolean(window.dragonDesktop?.isWindowMaximized?.())
    } catch {
      return false
    }
  })

  useEffect(() => {
    if (!hasDesktopWindowControls()) return
    const bridge = window.dragonDesktop
    try {
      setMaximized(Boolean(bridge?.isWindowMaximized?.()))
    } catch {
      /* 读取失败按未最大化处理 */
    }
    bridge?.onWindowState?.((state) => setMaximized(Boolean(state.maximized)))
    return () => bridge?.offWindowState?.()
  }, [])

  if (!hasDesktopWindowControls()) return null
  const bridge = window.dragonDesktop

  return (
    <div className="dragon-window-controls" role="group" aria-label={t('窗口控制')}>
      <button
        type="button"
        className="dragon-window-btn"
        aria-label={t('最小化')}
        title={t('最小化')}
        onClick={() => bridge?.minimizeWindow?.()}
      >
        <Minus size={15} strokeWidth={2} />
      </button>
      <button
        type="button"
        className="dragon-window-btn"
        aria-label={maximized ? t('向下还原') : t('最大化')}
        title={maximized ? t('向下还原') : t('最大化')}
        onClick={() => bridge?.toggleMaximizeWindow?.()}
      >
        {maximized ? <Copy size={13} strokeWidth={1.8} /> : <Square size={12} strokeWidth={1.9} />}
      </button>
      <button
        type="button"
        className="dragon-window-btn close"
        aria-label={t('关闭')}
        title={t('关闭')}
        onClick={() => bridge?.closeWindow?.()}
      >
        <X size={16} strokeWidth={2} />
      </button>
    </div>
  )
}
