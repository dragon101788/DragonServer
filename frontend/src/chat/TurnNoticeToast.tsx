import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { BellRing, X } from 'lucide-react'
import { useTurnNoticeStore } from './turnNotice'
import './turnNotice.css'

const TOAST_DURATION_MS = 8000

/** 与全局 toast/通知保持一致的顶部安全距离（桌面无边框标题栏、Android 状态栏）。 */
function toastTopOffset(fullscreen: boolean): number {
  if (fullscreen) return 16
  if (typeof window === 'undefined') return 16
  if (typeof window.dragonDesktop?.minimizeWindow === 'function') return 44
  if (window.DragonAndroid) {
    let statusBarHeight = 0
    try {
      statusBarHeight = Number(window.DragonAndroid.getStatusBarHeight?.() || 0)
    } catch {
      statusBarHeight = 0
    }
    if (!Number.isFinite(statusBarHeight) || statusBarHeight < 0) statusBarHeight = 0
    return Math.round(Math.max(64, statusBarHeight + 16))
  }
  return 16
}

/**
 * AI 任务完成提示：可点击返回对应对话。
 * 全屏视频时把提示挂到 document.fullscreenElement 内部，保证提示可见且可点。
 */
export default function TurnNoticeToast() {
  const { t } = useTranslation()
  const notice = useTurnNoticeStore((state) => state.notice)
  const dismiss = useTurnNoticeStore((state) => state.dismiss)
  const [fullscreenElement, setFullscreenElement] = useState<Element | null>(() =>
    typeof document !== 'undefined' ? document.fullscreenElement : null,
  )

  useEffect(() => {
    const update = () => setFullscreenElement(document.fullscreenElement)
    document.addEventListener('fullscreenchange', update)
    document.addEventListener('webkitfullscreenchange', update)
    update()
    return () => {
      document.removeEventListener('fullscreenchange', update)
      document.removeEventListener('webkitfullscreenchange', update)
    }
  }, [])

  const noticeId = notice?.id
  useEffect(() => {
    if (noticeId === undefined) return
    const timer = window.setTimeout(() => dismiss(noticeId), TOAST_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [dismiss, noticeId])

  if (!notice) return null

  const activate = () => {
    const current = useTurnNoticeStore.getState().notice
    if (!current || current.id !== notice.id) return
    dismiss(current.id)
    try {
      current.onOpen()
    } catch {
      // 导航失败不影响页面继续使用
    }
  }

  const fullscreen = Boolean(
    fullscreenElement && fullscreenElement !== document.body && fullscreenElement.isConnected,
  )
  const target = fullscreen && fullscreenElement ? fullscreenElement : document.body

  return createPortal(
    <div
      className="dragon-turn-toast"
      role="button"
      tabIndex={0}
      style={{ top: toastTopOffset(fullscreen) }}
      aria-label={t('AI 任务已完成，点击返回对话')}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          activate()
        }
      }}
    >
      <span className="dragon-turn-toast-icon" aria-hidden="true">
        <BellRing size={17} />
      </span>
      <span className="dragon-turn-toast-body">
        <strong>{t('AI 任务已完成')}</strong>
        <span title={notice.conversationTitle}>
          {notice.conversationTitle
            ? t('「{{title}}」点击返回对话', { title: notice.conversationTitle })
            : t('点击返回对话')}
        </span>
      </span>
      <button
        type="button"
        className="dragon-turn-toast-close"
        aria-label={t('关闭')}
        onClick={(event) => {
          event.stopPropagation()
          dismiss(notice.id)
        }}
      >
        <X size={14} />
      </button>
    </div>,
    target,
  )
}
