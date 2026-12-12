import { useEffect, useState } from 'react'
import { Music2, Pause, Play, SkipForward, X } from 'lucide-react'
import { useMusicStore } from '../../music/store'

export function MiniPlayer() {
  const tracks = useMusicStore((state) => state.tracks)
  const index = useMusicStore((state) => state.index)
  const playing = useMusicStore((state) => state.playing)
  const position = useMusicStore((state) => state.position)
  const duration = useMusicStore((state) => state.duration)
  const info = useMusicStore((state) => state.info)
  const setOpen = useMusicStore((state) => state.setOpen)
  const toggle = useMusicStore((state) => state.toggle)
  const next = useMusicStore((state) => state.next)
  const stop = useMusicStore((state) => state.stop)
  const [coverFailed, setCoverFailed] = useState(false)

  const track = tracks[index]
  const trackInfo = track ? info[track.path] : undefined
  const title = trackInfo?.title || track?.title || track?.name || ''
  const artist = trackInfo?.artist || track?.artist || '未知歌手'
  const coverUrl = trackInfo?.coverUrl || ''
  const percent = duration > 0 ? Math.min(100, (position / duration) * 100) : 0

  useEffect(() => {
    setCoverFailed(false)
  }, [coverUrl])

  if (!track) return null

  return (
    <div className="dragon-mini-player" role="region" aria-label="迷你播放器">
      <span className="dragon-mini-player-progress" style={{ width: `${percent}%` }} />
      <button
        type="button"
        className="dragon-mini-player-main"
        aria-label="打开播放器"
        onClick={() => setOpen(true)}
      >
        <span className={`dragon-mini-cover${coverUrl && !coverFailed ? '' : ' fallback'}`}>
          {coverUrl && !coverFailed ? (
            <img src={coverUrl} alt="" draggable={false} onError={() => setCoverFailed(true)} />
          ) : (
            <Music2 size={20} />
          )}
        </span>
        <span className="dragon-mini-text">
          <strong title={title}>{title}</strong>
          <small title={artist}>{artist}</small>
        </span>
      </button>
      <div className="dragon-mini-actions">
        <button type="button" aria-label={playing ? '暂停' : '播放'} onClick={toggle}>
          {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
        </button>
        <button type="button" aria-label="下一曲" onClick={next}>
          <SkipForward size={19} />
        </button>
        <button type="button" aria-label="停止播放" onClick={stop}>
          <X size={18} />
        </button>
      </div>
    </div>
  )
}
