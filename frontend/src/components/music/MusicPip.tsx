import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Music2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react'
import { closePipWindow } from '../../music/pipWindow'
import { useMusicStore } from '../../music/store'
import { MusicProgress } from './MusicProgress'

export function MusicPip({ mode }: { mode: 'native' | 'document' }) {
  const { t } = useTranslation()
  const tracks = useMusicStore((state) => state.tracks)
  const index = useMusicStore((state) => state.index)
  const playing = useMusicStore((state) => state.playing)
  const position = useMusicStore((state) => state.position)
  const duration = useMusicStore((state) => state.duration)
  const info = useMusicStore((state) => state.info)
  const toggle = useMusicStore((state) => state.toggle)
  const next = useMusicStore((state) => state.next)
  const previous = useMusicStore((state) => state.previous)
  const seek = useMusicStore((state) => state.seek)
  const [coverFailed, setCoverFailed] = useState(false)

  const track = tracks[index]
  const trackInfo = track ? info[track.path] : undefined
  const title = trackInfo?.title || track?.title || track?.name || ''
  const artist = trackInfo?.artist || track?.artist || t('未知歌手')
  const coverUrl = trackInfo?.coverUrl || ''

  useEffect(() => {
    setCoverFailed(false)
  }, [coverUrl])

  if (!track) return null

  return (
    <div className="dragon-music-pip">
      <div className={`dragon-pip-cover${coverUrl && !coverFailed ? '' : ' fallback'}`}>
        {coverUrl && !coverFailed ? (
          <img src={coverUrl} alt="" draggable={false} onError={() => setCoverFailed(true)} />
        ) : (
          <Music2 size={22} />
        )}
      </div>
      <div className="dragon-pip-body">
        <div className="dragon-pip-head">
          <div className="dragon-pip-text">
            <strong title={title}>{title}</strong>
            <small title={artist}>{artist}</small>
          </div>
          <div className="dragon-pip-actions">
            <button type="button" aria-label={t('上一曲')} onClick={previous}>
              <SkipBack size={18} />
            </button>
            <button
              type="button"
              className="dragon-pip-play"
              aria-label={playing ? t('暂停') : t('播放')}
              onClick={toggle}
            >
              {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
            </button>
            <button type="button" aria-label={t('下一曲')} onClick={next}>
              <SkipForward size={18} />
            </button>
            {mode === 'document' && (
              <button type="button" aria-label={t('关闭小窗口')} onClick={closePipWindow}>
                <X size={16} />
              </button>
            )}
          </div>
        </div>
        <MusicProgress position={position} duration={duration} onSeek={seek} compact />
      </div>
    </div>
  )
}
