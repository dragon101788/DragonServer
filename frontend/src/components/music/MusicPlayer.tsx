import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReactNode } from 'react'
import { App as AntdApp, Drawer, Dropdown, Slider, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import {
  ChevronDown,
  ListMusic,
  ListOrdered,
  MicVocal,
  Music2,
  MoreHorizontal,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { isAndroidDevice, isDevicePath } from '../../api/device'
import { useIsMobile } from '../../hooks/useIsMobile'
import { getEngine } from '../../music/engine'
import { openPipWindow, supportsDocumentPip } from '../../music/pipWindow'
import { useMusicStore } from '../../music/store'
import { MODE_LABEL, MODE_ORDER, type MusicMode } from '../../music/types'
import { CoverFallback } from './CoverFallback'
import { LyricsView } from './LyricsView'
import { MusicProgress } from './MusicProgress'
import { Visualizer } from './Visualizer'

const MODE_ICON: Record<MusicMode, ReactNode> = {
  order: <ListOrdered size={19} />,
  loop: <Repeat size={19} />,
  one: <Repeat1 size={19} />,
  shuffle: <Shuffle size={19} />,
}

function hueOf(text: string): number {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) % 360
  }
  return hash
}

export function MusicPlayer() {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const isMobile = useIsMobile()
  const tracks = useMusicStore((state) => state.tracks)
  const index = useMusicStore((state) => state.index)
  const playing = useMusicStore((state) => state.playing)
  const position = useMusicStore((state) => state.position)
  const duration = useMusicStore((state) => state.duration)
  const mode = useMusicStore((state) => state.mode)
  const volume = useMusicStore((state) => state.volume)
  const info = useMusicStore((state) => state.info)
  const lyrics = useMusicStore((state) => state.lyrics)
  const onlineLyrics = useMusicStore((state) => state.onlineLyrics)
  const setOpen = useMusicStore((state) => state.setOpen)
  const toggle = useMusicStore((state) => state.toggle)
  const next = useMusicStore((state) => state.next)
  const previous = useMusicStore((state) => state.previous)
  const seek = useMusicStore((state) => state.seek)
  const setMode = useMusicStore((state) => state.setMode)
  const setVolume = useMusicStore((state) => state.setVolume)
  const setOnlineLyrics = useMusicStore((state) => state.setOnlineLyrics)
  const stop = useMusicStore((state) => state.stop)
  const playIndex = useMusicStore((state) => state.playIndex)

  const [mobileView, setMobileView] = useState<'cover' | 'lyrics'>('cover')
  const [playlistOpen, setPlaylistOpen] = useState(false)
  const [coverFailed, setCoverFailed] = useState(false)
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null)
  const lastVolume = useRef(0.8)

  const track = tracks[index]
  const trackInfo = track ? info[track.path] : undefined
  const title = trackInfo?.title || track?.title || track?.name || ''
  const artist = trackInfo?.artist || track?.artist || t('未知歌手')
  const album = trackInfo?.album || track?.album || ''
  const coverUrl = trackInfo?.coverUrl || ''
  const hue = useMemo(() => hueOf(title || 'dragon'), [title])
  const sourceLabel = track && isDevicePath(track.path) ? t('本机存储') : t('云盘')

  useEffect(() => {
    setAnalyser(getEngine().getAnalyser())
  }, [])

  useEffect(() => {
    setCoverFailed(false)
  }, [coverUrl])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (event.code === 'Space') {
        event.preventDefault()
        toggle()
      } else if (event.key === 'ArrowRight') {
        seek(Math.min(duration || position, position + 5))
      } else if (event.key === 'ArrowLeft') {
        seek(Math.max(0, position - 5))
      } else if (event.key === 'Escape') {
        // 播放列表抽屉打开时先关抽屉，再按一次才最小化播放器。
        if (playlistOpen) setPlaylistOpen(false)
        else setOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [duration, position, seek, setOpen, toggle, playlistOpen])

  if (!track) return null

  const enterPip = async () => {
    if (isAndroidDevice() && window.DragonAndroid?.enterMusicPip) {
      window.DragonAndroid.enterMusicPip()
      return
    }
    if (supportsDocumentPip()) {
      const win = await openPipWindow()
      if (!win) message.info(t('画中画窗口没有打开'))
      return
    }
    message.info(t('当前环境不支持画中画，最小化后仍会继续播放'))
  }

  const modeItems: MenuProps['items'] = MODE_ORDER.map((item) => ({
    key: item,
    label: t(MODE_LABEL[item]),
    icon: MODE_ICON[item],
  }))

  const moreItems: MenuProps['items'] = [
    { key: 'pip', label: t('小窗口播放'), icon: <PictureInPicture2 size={16} /> },
    {
      key: 'lyrics',
      label: onlineLyrics ? t('在线歌词：已开启') : t('在线歌词：已关闭'),
      icon: <MicVocal size={16} />,
    },
    { type: 'divider' },
    { key: 'stop', label: t('停止播放'), icon: <Square size={15} />, danger: true },
  ]

  const playlist = (
    <div className="dragon-music-playlist">
      {tracks.map((item, trackIndex) => {
        const itemInfo = info[item.path]
        return (
          <button
            key={item.path}
            type="button"
            className={`dragon-music-playlist-item${trackIndex === index ? ' active' : ''}`}
            onClick={() => {
              playIndex(trackIndex)
              setPlaylistOpen(false)
            }}
          >
            <span className="dragon-music-playlist-index">
              {trackIndex === index && playing ? <Music2 size={15} /> : trackIndex + 1}
            </span>
            <span className="dragon-music-playlist-text">
              <strong>{itemInfo?.title || item.title || item.name}</strong>
              <small>{itemInfo?.artist || item.artist || t('未知歌手')}</small>
            </span>
          </button>
        )
      })}
    </div>
  )

  return (
    <div
      className="dragon-music-player"
      style={{ ['--dragon-music-hue' as string]: hue }}
      role="dialog"
      aria-modal="true"
      aria-label={t('音乐播放器')}
    >
      <div
        className="dragon-music-backdrop"
        style={
          coverUrl && !coverFailed
            ? { backgroundImage: `url("${coverUrl}")` }
            : undefined
        }
      />
      <Visualizer playing={playing} analyser={analyser} hue={hue} />

      <header className="dragon-music-header">
        <button
          type="button"
          className="dragon-music-icon-btn"
          aria-label={t('最小化')}
          onClick={() => setOpen(false)}
        >
          <ChevronDown size={22} />
        </button>
        <div className="dragon-music-header-title">
          <strong>{t('正在播放')}</strong>
          <span>{sourceLabel}</span>
        </div>
        <Dropdown
          trigger={['click']}
          menu={{
            items: moreItems,
            onClick: ({ key }) => {
              if (key === 'pip') void enterPip()
              else if (key === 'lyrics') setOnlineLyrics(!onlineLyrics)
              else if (key === 'stop') stop()
            },
          }}
          placement="bottomRight"
        >
          <button type="button" className="dragon-music-icon-btn" aria-label={t('更多')}>
            <MoreHorizontal size={20} />
          </button>
        </Dropdown>
      </header>

      <main className={`dragon-music-main${isMobile ? ` mobile ${mobileView}` : ''}`}>
        {isMobile && (
          <div className="dragon-music-tabs">
            <button
              type="button"
              className={mobileView === 'cover' ? 'active' : ''}
              onClick={() => setMobileView('cover')}
            >
              {t('封面')}
            </button>
            <button
              type="button"
              className={mobileView === 'lyrics' ? 'active' : ''}
              onClick={() => setMobileView('lyrics')}
            >
              {t('歌词')}
            </button>
          </div>
        )}
        <section className="dragon-music-art">
          <div
            className={`dragon-music-cover${coverUrl && !coverFailed ? '' : ' fallback'}`}
          >
            {coverUrl && !coverFailed ? (
              <img
                src={coverUrl}
                alt=""
                draggable={false}
                onError={() => setCoverFailed(true)}
              />
            ) : (
              <CoverFallback key={track.path} playing={playing} analyser={analyser} hue={hue} />
            )}
          </div>
          <div className="dragon-music-meta">
            <h1 title={title}>{title}</h1>
            <p>{artist}</p>
            {album && <span>{album}</span>}
          </div>
        </section>

        <section className="dragon-music-side">
          {(!isMobile || mobileView === 'lyrics') && (
            <LyricsView lyrics={lyrics} position={position} onSeek={seek} />
          )}
        </section>
      </main>

      <footer className="dragon-music-footer">
        <MusicProgress position={position} duration={duration} onSeek={seek} />
        <div className="dragon-music-controls">
          <Dropdown
            trigger={['click']}
            menu={{
              items: modeItems,
              selectable: true,
              selectedKeys: [mode],
              onClick: ({ key }) => setMode(key as MusicMode),
            }}
            placement="top"
          >
            <Tooltip title={t(MODE_LABEL[mode])}>
              <button type="button" className="dragon-music-icon-btn" aria-label={t(MODE_LABEL[mode])}>
                {MODE_ICON[mode]}
              </button>
            </Tooltip>
          </Dropdown>
          <button type="button" className="dragon-music-icon-btn" aria-label={t('上一曲')} onClick={previous}>
            <SkipBack size={22} />
          </button>
          <button
            type="button"
            className="dragon-music-play"
            aria-label={playing ? t('暂停') : t('播放')}
            onClick={toggle}
          >
            {playing ? <Pause size={28} fill="currentColor" /> : <Play size={28} fill="currentColor" />}
          </button>
          <button type="button" className="dragon-music-icon-btn" aria-label={t('下一曲')} onClick={next}>
            <SkipForward size={22} />
          </button>
          <button
            type="button"
            className="dragon-music-icon-btn"
            aria-label={t('播放列表')}
            onClick={() => setPlaylistOpen(true)}
          >
            <ListMusic size={20} />
          </button>
        </div>

        {!isMobile && (
          <div className="dragon-music-volume">
            <button
              type="button"
              className="dragon-music-icon-btn"
              aria-label={volume === 0 ? t('取消静音') : t('静音')}
              onClick={() => {
                if (volume > 0) {
                  lastVolume.current = volume
                  setVolume(0)
                } else {
                  setVolume(lastVolume.current || 0.8)
                }
              }}
            >
              {volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
            </button>
            <Slider
              min={0}
              max={1}
              step={0.01}
              value={volume}
              onChange={(value) => setVolume(value)}
              tooltip={{ formatter: (value) => `${Math.round((value || 0) * 100)}%` }}
            />
          </div>
        )}
      </footer>

      <Drawer
        title={t('播放列表')}
        placement={isMobile ? 'bottom' : 'right'}
        height={isMobile ? '62vh' : undefined}
        width={isMobile ? undefined : 380}
        open={playlistOpen}
        onClose={() => setPlaylistOpen(false)}
        className="dragon-music-playlist-drawer"
        rootClassName="dragon-music-playlist-drawer-root"
      >
        <div className="dragon-music-playlist-head">
          <span>{t('共 {{count}} 首', { count: tracks.length })}</span>
          <button type="button" onClick={() => void enterPip()}>
            <PictureInPicture2 size={15} /> {t('小窗口')}
          </button>
        </div>
        {playlist}
      </Drawer>
    </div>
  )
}
