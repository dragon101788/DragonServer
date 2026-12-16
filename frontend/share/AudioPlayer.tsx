import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileAudio, Pause, Play, Shuffle, SkipBack, SkipForward } from 'lucide-react'
import {
  fileUrl,
  formatBytes,
  formatClock,
  type ShareEntry,
  type ShareInfo,
} from './api'

const SHUFFLE_STORAGE_KEY = 'dragon.videoShuffle'

function loadShuffle(): boolean {
  try {
    return localStorage.getItem(SHUFFLE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function saveShuffle(value: boolean): void {
  try {
    localStorage.setItem(SHUFFLE_STORAGE_KEY, value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function progressKey(prefix: string, path: string): string {
  return `${prefix}:${path}`
}

function readProgress(key: string): number {
  try {
    const value = Number(localStorage.getItem(key))
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function writeProgress(key: string, value: number): void {
  try {
    if (value > 0) localStorage.setItem(key, String(Math.floor(value)))
    else localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

interface ShareAudioPlayerProps {
  info: ShareInfo
  entry: ShareEntry
  playlist: ShareEntry[]
  onSelect: (entry: ShareEntry) => void
  embedded?: boolean
  resumeKeyPrefix?: string
}

/** 分享页音乐播放器：顺序/随机切歌、自动下一首、播放进度记忆。 */
export function ShareAudioPlayer({
  info,
  entry,
  playlist,
  onSelect,
  embedded = false,
  resumeKeyPrefix,
}: ShareAudioPlayerProps) {
  const tracks = useMemo(() => {
    if (playlist.some((item) => item.path === entry.path)) return playlist
    return [entry, ...playlist]
  }, [playlist, entry])
  const index = Math.max(
    0,
    tracks.findIndex((item) => item.path === entry.path),
  )
  const hasSiblings = tracks.length > 1
  const [shuffleOn, setShuffleOn] = useState(loadShuffle)
  const shuffleRef = useRef(shuffleOn)
  shuffleRef.current = shuffleOn
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [resumeAt, setResumeAt] = useState(0)
  const [notice, setNotice] = useState('')
  const audioRef = useRef<HTMLAudioElement>(null)
  const entryPathRef = useRef(entry.path)
  entryPathRef.current = entry.path
  const prefixRef = useRef(resumeKeyPrefix)
  prefixRef.current = resumeKeyPrefix
  const lastSavedRef = useRef(0)
  const noticeTimerRef = useRef<number | undefined>(undefined)
  const url = fileUrl(info, entry.path, 'preview')

  const showNotice = useCallback((text: string) => {
    setNotice(text)
    window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 4000)
  }, [])

  const saveCurrent = useCallback(() => {
    const prefix = prefixRef.current
    const audio = audioRef.current
    if (!prefix || !audio) return
    const total = Number(audio.duration)
    const current = Number(audio.currentTime)
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(current)) return
    const key = progressKey(prefix, entryPathRef.current)
    if (audio.ended || current < 3 || current >= total - 3) writeProgress(key, 0)
    else {
      writeProgress(key, current)
      lastSavedRef.current = Date.now()
    }
  }, [])

  useEffect(() => {
    setPlaying(false)
    setTime(0)
    setDuration(0)
    setResumeAt(0)
    setNotice('')
    lastSavedRef.current = 0
  }, [entry.path])

  useEffect(() => {
    return () => {
      window.clearTimeout(noticeTimerRef.current)
      saveCurrent()
    }
  }, [saveCurrent])

  const goPrevious = useCallback(() => {
    if (shuffleRef.current) {
      const pool = tracks.filter((item) => item.path !== entry.path)
      if (pool.length) onSelect(pool[Math.floor(Math.random() * pool.length)])
      return
    }
    if (index > 0) onSelect(tracks[index - 1])
  }, [entry.path, index, onSelect, tracks])

  const goNext = useCallback(() => {
    if (shuffleRef.current) {
      const pool = tracks.filter((item) => item.path !== entry.path)
      if (pool.length) onSelect(pool[Math.floor(Math.random() * pool.length)])
      return
    }
    if (index >= 0 && index < tracks.length - 1) onSelect(tracks[index + 1])
  }, [entry.path, index, onSelect, tracks])

  const toggleShuffle = () => {
    const next = !shuffleOn
    shuffleRef.current = next
    setShuffleOn(next)
    saveShuffle(next)
  }

  const handleLoadedMetadata = () => {
    const audio = audioRef.current
    if (!audio) return
    const total = Number.isFinite(audio.duration) ? audio.duration : 0
    setDuration(total)
    let saved = 0
    if (resumeKeyPrefix) {
      const key = progressKey(resumeKeyPrefix, entry.path)
      const value = readProgress(key)
      if (value >= 3 && total > 0 && value < total - 3) {
        saved = value
        try {
          audio.currentTime = value
          setTime(value)
        } catch {
          saved = 0
        }
      } else if (value) {
        writeProgress(key, 0)
      }
    }
    setResumeAt(saved)
    if (saved > 0) showNotice(`已从上次进度 ${formatClock(saved)} 继续播放`)
    void audio.play().catch(() => {
      /* 自动播放被浏览器拦截时保留按钮，等用户点击 */
    })
  }

  const handleTimeUpdate = () => {
    const audio = audioRef.current
    if (!audio) return
    setTime(audio.currentTime)
    if (!audio.paused && Date.now() - lastSavedRef.current > 4000) saveCurrent()
  }

  const handleEnded = () => {
    setPlaying(false)
    if (resumeKeyPrefix) writeProgress(progressKey(resumeKeyPrefix, entry.path), 0)
    setResumeAt(0)
    const nextIndex = index + 1
    if (shuffleRef.current) goNext()
    else if (nextIndex < tracks.length) onSelect(tracks[nextIndex])
  }

  const togglePlay = () => {
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) void audio.play().catch(() => {})
    else audio.pause()
  }

  const seek = (value: number) => {
    const audio = audioRef.current
    if (!audio) return
    try {
      audio.currentTime = value
      setTime(value)
    } catch {
      /* ignore */
    }
  }

  const canPrevious = hasSiblings && (shuffleOn || index > 0)
  const canNext = hasSiblings && (shuffleOn || index < tracks.length - 1)
  const percent = duration > 0 ? Math.min(100, Math.max(0, (resumeAt / duration) * 100)) : 0

  return (
    <div className={`share-audio-player${embedded ? ' is-inline' : ''}`}>
      <div className="share-audio-art">
        <FileAudio size={embedded ? 54 : 44} />
        {notice && <span className="share-audio-notice">{notice}</span>}
      </div>
      <div className="share-audio-main">
        <div className="share-audio-title" title={entry.name}>
          {entry.name}
        </div>
        <div className="share-audio-sub">
          音乐{entry.size ? ` · ${formatBytes(entry.size)}` : ''}
          {hasSiblings ? ` · ${index + 1} / ${tracks.length}` : ''}
        </div>
        <div className="share-audio-range-wrap">
          <input
            className="share-audio-range"
            type="range"
            min={0}
            max={duration > 0 ? duration : 0}
            step={0.1}
            value={duration > 0 ? Math.min(time, duration) : 0}
            disabled={duration <= 0}
            aria-label="播放进度"
            onChange={(event) => seek(Number(event.target.value))}
          />
          {resumeAt > 0 && duration > 0 && (
            <span
              className="share-audio-marker"
              style={{ left: `${percent}%` }}
              title={`上次看到 ${formatClock(resumeAt)}`}
            />
          )}
        </div>
        <div className="share-audio-time">
          <span>{formatClock(time)}</span>
          <span>{formatClock(duration)}</span>
        </div>
        <div className="share-audio-controls">
          <button
            type="button"
            className="share-audio-btn"
            aria-label="上一曲"
            disabled={!canPrevious}
            onClick={goPrevious}
          >
            <SkipBack size={20} />
          </button>
          <button
            type="button"
            className="share-audio-btn primary"
            aria-label={playing ? '暂停' : '播放'}
            onClick={togglePlay}
          >
            {playing ? <Pause size={24} /> : <Play size={24} />}
          </button>
          <button
            type="button"
            className="share-audio-btn"
            aria-label="下一曲"
            disabled={!canNext}
            onClick={goNext}
          >
            <SkipForward size={20} />
          </button>
          {hasSiblings && (
            <button
              type="button"
              className={`share-audio-btn${shuffleOn ? ' active' : ''}`}
              aria-label="随机播放"
              aria-pressed={shuffleOn}
              title={shuffleOn ? '随机播放：开' : '随机播放：关'}
              onClick={toggleShuffle}
            >
              <Shuffle size={19} />
            </button>
          )}
        </div>
        {!embedded && notice && <div className="share-audio-inline-notice">{notice}</div>}
      </div>
      <audio
        key={entry.path}
        ref={audioRef}
        className="share-audio-element"
        src={url}
        preload="metadata"
        onLoadedMetadata={handleLoadedMetadata}
        onTimeUpdate={handleTimeUpdate}
        onPlay={() => setPlaying(true)}
        onPause={() => {
          setPlaying(false)
          saveCurrent()
        }}
        onEnded={handleEnded}
      />
    </div>
  )
}
