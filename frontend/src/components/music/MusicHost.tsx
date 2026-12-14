import { useEffect, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { isAndroidDevice } from '../../api/device'
import { useAuthStore } from '../../stores/auth'
import { getEngine } from '../../music/engine'
import { loadMusicLyrics } from '../../music/lyrics'
import { cachedEmbeddedLyrics, loadTrackInfo } from '../../music/metadata'
import {
  closePipWindow,
  getPipWindow,
  subscribePipWindow,
} from '../../music/pipWindow'
import { useMusicStore } from '../../music/store'
import { MiniPlayer } from './MiniPlayer'
import { MusicPip } from './MusicPip'
import { MusicPlayer } from './MusicPlayer'
import './music.css'

export function MusicHost() {
  const token = useAuthStore((state) => state.token)
  const ready = useAuthStore((state) => state.ready)
  const tracks = useMusicStore((state) => state.tracks)
  const index = useMusicStore((state) => state.index)
  const open = useMusicStore((state) => state.open)
  const pip = useMusicStore((state) => state.pip)
  const onlineLyrics = useMusicStore((state) => state.onlineLyrics)
  const track = tracks[index]
  const pipWindow = useSyncExternalStore(subscribePipWindow, getPipWindow, () => null)

  useEffect(() => {
    const engine = getEngine()
    const { mode, volume } = useMusicStore.getState()
    engine.setMode(mode)
    engine.setVolume(volume)
    const unsubscribe = engine.subscribe((snapshot) =>
      useMusicStore.getState().applyEngine(snapshot),
    )
    engine.init()
    return unsubscribe
  }, [])

  useEffect(() => {
    window.__dragonPipChanged = (active) => {
      useMusicStore.getState().setPip(active)
    }
    return () => {
      delete window.__dragonPipChanged
    }
  }, [])

  // 当前曲目的标签、封面、歌词；切歌后丢弃过期结果。
  // 等登录态恢复完成（缓存作用域就绪）后再加载，命中本地音频缓存时无需访问网络。
  useEffect(() => {
    if (!ready || !track) return
    const path = track.path
    let cancelled = false
    const state = useMusicStore.getState()
    const cachedInfo = state.info[path]
    const currentLyrics = state.lyrics?.path === path ? state.lyrics : null
    if (currentLyrics && (currentLyrics.source !== 'none' || !onlineLyrics)) return

    void (async () => {
      let info = cachedInfo
      let embedded = cachedEmbeddedLyrics(path)
      let duration = state.duration || track.duration
      if (!info) {
        const loaded = await loadTrackInfo(track)
        if (cancelled) return
        info = loaded.info
        embedded = loaded.embeddedLyrics
        duration = loaded.duration || duration
        useMusicStore.getState().setInfo(path, info)
        if (duration > 0) {
          useMusicStore.setState((previous) => {
            const tracksNext = previous.tracks.slice()
            const position = tracksNext.findIndex((item) => item.path === path)
            if (position >= 0) {
              tracksNext[position] = { ...tracksNext[position], duration }
            }
            return { tracks: tracksNext }
          })
        }
      } else if (!embedded) {
        embedded = cachedEmbeddedLyrics(path)
      }
      if (!info) return
      const lyrics = await loadMusicLyrics({
        track,
        info,
        embedded,
        lrcPath: state.lrcPaths[path],
        duration: duration || track.duration,
        online: onlineLyrics,
      })
      if (cancelled) return
      useMusicStore.getState().setLyrics(lyrics)
    })()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.path, onlineLyrics, ready])

  // 停止播放后关闭还在的小窗口。
  useEffect(() => {
    if (!track && pipWindow) closePipWindow()
  }, [track, pipWindow])

  if (!track) return null
  // 普通浏览器/桌面客户端未登录时只有登录页，不显示上次遗留的云盘播放条。
  if (!token && !isAndroidDevice()) return null

  return (
    <>
      {pip ? (
        <div className="dragon-music-pip-shell">
          <MusicPip mode="native" />
        </div>
      ) : open ? (
        <MusicPlayer />
      ) : (
        <MiniPlayer />
      )}
      {pipWindow &&
        createPortal(<MusicPip mode="document" />, pipWindow.document.body)}
    </>
  )
}
