import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { MicVocal } from 'lucide-react'
import { currentLyricIndex } from '../../music/lyrics'
import type { MusicLyrics } from '../../music/types'

interface LyricsViewProps {
  lyrics: MusicLyrics | null
  position: number
  onSeek: (seconds: number) => void
  compact?: boolean
}

export function LyricsView({ lyrics, position, onSeek, compact = false }: LyricsViewProps) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const lineRefs = useRef<(HTMLParagraphElement | null)[]>([])
  const active =
    lyrics?.timed ? currentLyricIndex(lyrics.lines, position) : -1

  useEffect(() => {
    if (active < 0) return
    const container = containerRef.current
    const element = lineRefs.current[active]
    if (!container || !element) return
    const top = element.offsetTop - container.clientHeight / 2 + element.clientHeight / 2
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }, [active])

  if (!lyrics || !lyrics.lines.length) {
    return (
      <div className={`dragon-music-lyrics dragon-music-lyrics-empty${compact ? ' compact' : ''}`}>
        <MicVocal size={30} />
        <p>{t('暂无歌词')}</p>
        <span>{t('把同名 .lrc 放到歌曲旁边，或在歌曲标签里写入歌词即可显示')}</span>
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      className={`dragon-music-lyrics${compact ? ' compact' : ''}${lyrics.timed ? '' : ' plain'}`}
    >
      <div className="dragon-music-lyrics-pad" />
      {lyrics.lines.map((line, index) => (
        <p
          key={`${line.time}-${index}`}
          ref={(element) => {
            lineRefs.current[index] = element
          }}
          className={
            line.time >= 0 && index === active
              ? 'dragon-music-lyric active'
              : line.time >= 0 && index < active
                ? 'dragon-music-lyric passed'
                : 'dragon-music-lyric'
          }
          onClick={() => {
            if (line.time >= 0) onSeek(line.time)
          }}
        >
          {line.text}
        </p>
      ))}
      <div className="dragon-music-lyrics-pad" />
    </div>
  )
}
