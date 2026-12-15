import { useEffect, useRef, useState, type CSSProperties } from 'react'

const MARQUEE_GAP = 28

/**
 * 会话标题按钮：固定宽度内显示，文字超出时循环滚动。
 * 不超出时保持普通静态标题；点击仍然触发归位目录。
 */
export default function ChatTitleButton({
  title,
  hint,
  onClick,
}: {
  title: string
  hint: string
  onClick: () => void
}) {
  const viewportRef = useRef<HTMLSpanElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  const [marquee, setMarquee] = useState<{ shift: number; duration: number } | null>(null)

  useEffect(() => {
    const viewport = viewportRef.current
    const text = textRef.current
    if (!viewport || !text) return
    let frame = 0
    const measure = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const textWidth = text.getBoundingClientRect().width
        const viewportWidth = viewport.clientWidth
        if (textWidth > viewportWidth + 0.5) {
          const shift = Math.ceil(textWidth + MARQUEE_GAP)
          // 约 24px/s，标题越长滚动越慢一些，避免扫读跟不上。
          const duration = Math.max(4, Math.min(16, shift / 24))
          setMarquee((previous) => (
            previous && previous.shift === shift && previous.duration === duration
              ? previous
              : { shift, duration }
          ))
        } else {
          setMarquee((previous) => (previous === null ? previous : null))
        }
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(text)
    window.addEventListener('resize', measure)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [title])

  const trackStyle = marquee
    ? ({
      '--dragon-title-shift': `${marquee.shift}px`,
      '--marquee-duration': `${marquee.duration}s`,
    } as CSSProperties)
    : undefined

  return (
    <button
      type="button"
      className={`dragon-chat-title-name${marquee ? ' is-scrolling' : ''}`}
      title={hint}
      onClick={onClick}
    >
      <span className="dragon-chat-title-viewport" ref={viewportRef}>
        <span
          className="dragon-chat-title-track"
          style={trackStyle}
          data-title={marquee ? title : undefined}
        >
          <span className="dragon-chat-title-text" ref={textRef}>{title}</span>
        </span>
      </span>
    </button>
  )
}
