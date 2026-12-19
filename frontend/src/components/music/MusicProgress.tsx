import { useState } from 'react'
import { useTranslation } from 'react-i18next'

interface MusicProgressProps {
  position: number
  duration: number
  onSeek: (seconds: number) => void
  compact?: boolean
}

export function formatTime(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0:00'
  const total = Math.floor(value)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function MusicProgress({ position, duration, onSeek, compact }: MusicProgressProps) {
  const { t } = useTranslation()
  const [scrub, setScrub] = useState<number | null>(null)
  const max = Math.max(1, duration || 0)
  const value = Math.min(scrub ?? position, max)
  const percent = Math.max(0, Math.min(100, (value / max) * 100))

  return (
    <div className={`dragon-music-progress${compact ? ' compact' : ''}`}>
      <span>{formatTime(value)}</span>
      <input
        type="range"
        min={0}
        max={max}
        step={0.1}
        value={value}
        aria-label={t('播放进度')}
        style={{ ['--dragon-progress' as string]: `${percent}%` }}
        onChange={(event) => setScrub(Number(event.target.value))}
        onPointerUp={(event) => {
          const target = Number(event.currentTarget.value)
          setScrub(null)
          onSeek(target)
        }}
        onKeyUp={(event) => {
          if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
            setScrub(null)
            onSeek(Number(event.currentTarget.value))
          }
        }}
      />
      <span>{formatTime(duration)}</span>
    </div>
  )
}
