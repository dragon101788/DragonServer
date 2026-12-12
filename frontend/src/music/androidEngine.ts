import { deviceBaseUrl, isDevicePath } from '../api/device'
import { dirname, thumbUrl, webdavUrl } from '../api/webdav'
import type { MusicEngine } from './engine'
import type { EngineSnapshot, MusicMode, MusicTrack, TrackInfo } from './types'

interface NativeMusicState {
  playing?: boolean
  position?: number
  duration?: number
  index?: number
  volume?: number
  mode?: string
  mediaId?: string
}

type Listener = (snapshot: EngineSnapshot) => void

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function modeOf(value: string | undefined): MusicMode {
  return value === 'loop' || value === 'one' || value === 'shuffle' ? value : 'order'
}

/** 云盘媒体走本地 /stream 代理，避开 ExoPlayer 对自签名证书的校验；本机文件直接用 loopback。 */
function nativePlayUrl(path: string): string {
  const url = webdavUrl(path)
  if (isDevicePath(path)) return url
  const base = deviceBaseUrl()
  return base ? `${base}/stream?url=${encodeURIComponent(url)}` : url
}

function nativeArtworkUrl(path: string): string {
  const url = thumbUrl(dirname(path), 512, undefined, true)
  if (!url || isDevicePath(path)) return url
  const base = deviceBaseUrl()
  return base ? `${base}/stream?url=${encodeURIComponent(url)}` : url
}

/** 让 ExoPlayer 直接按扩展名选解析器，避免代理 URL 没有扩展名。 */
function mimeOfName(name: string): string {
  const extension = name.split('.').pop()?.toLowerCase() || ''
  switch (extension) {
    case 'mp3':
      return 'audio/mpeg'
    case 'm4a':
    case 'aac':
      return 'audio/mp4'
    case 'flac':
      return 'audio/flac'
    case 'ogg':
    case 'oga':
      return 'audio/ogg'
    case 'wav':
      return 'audio/wav'
    case 'wma':
      return 'audio/x-ms-wma'
    default:
      return ''
  }
}

export class AndroidMusicEngine implements MusicEngine {
  private tracks: MusicTrack[] = []
  private index = 0
  private mode: MusicMode = 'order'
  private volume = 1
  private playing = false
  private position = 0
  private duration = 0
  private loadedPath = ''
  private readonly listeners = new Set<Listener>()
  private initialized = false
  private readonly onVisibility = () => {
    if (!document.hidden) this.pollOnce()
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true
    window.__dragonMusicState = (json) => this.applyState(json)
    document.addEventListener('visibilitychange', this.onVisibility)
    this.pollOnce()
    window.setInterval(() => this.pollOnce(), 500)
  }

  private pollOnce(): void {
    if (document.hidden) return
    try {
      const raw = window.DragonAndroid?.musicGetState?.()
      if (raw) this.applyState(raw)
    } catch {
      /* 桥暂不可用 */
    }
  }

  private applyState(json: string): void {
    let state: NativeMusicState
    try {
      state = JSON.parse(json) as NativeMusicState
    } catch {
      return
    }
    const index = Number.isInteger(state.index) ? Number(state.index) : this.index
    const mediaPath = state.mediaId || this.tracks[index]?.path || this.loadedPath
    const changed =
      state.playing !== this.playing ||
      index !== this.index ||
      Math.abs((state.position ?? 0) - this.position) > 0.4 ||
      (state.duration ?? 0) !== this.duration ||
      modeOf(state.mode) !== this.mode
    this.playing = Boolean(state.playing)
    this.position = (state.position || 0) / 1000
    this.duration = (state.duration || 0) / 1000
    this.index = clamp(index, 0, Math.max(0, this.tracks.length - 1))
    // 原生服务空闲/还没连接时返回 {}，不要用它覆盖持久化的模式和音量。
    const hasMedia = Boolean(mediaPath) || this.playing || this.duration > 0
    if (hasMedia) {
      this.mode = modeOf(state.mode)
      if (typeof state.volume === 'number') this.volume = clamp(state.volume, 0, 1)
    }
    this.loadedPath = mediaPath
    if (changed) this.emit()
  }

  private emit(): void {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }

  private payload(play: boolean, index = this.index, position = 0) {
    return JSON.stringify({
      items: this.tracks.map((track) => ({
        url: nativePlayUrl(track.path),
        path: track.path,
        title: track.title || track.name,
        artist: track.artist || '',
        album: track.album || '',
        mime: mimeOfName(track.name),
        artwork: nativeArtworkUrl(track.path),
      })),
      index,
      position: Math.round(position * 1000),
      mode: this.mode,
      volume: this.volume,
      play,
    })
  }

  load(tracks: MusicTrack[], index: number, position: number, play: boolean): void {
    this.tracks = tracks
    this.index = clamp(index, 0, Math.max(0, tracks.length - 1))
    this.loadedPath = tracks[this.index]?.path || ''
    this.position = position
    this.playing = play
    this.emit()
    try {
      window.DragonAndroid?.musicLoad?.(this.payload(play, this.index, position))
    } catch {
      /* 桥不可用时保持 UI 状态 */
    }
  }

  playIndex(index: number, play = true): void {
    this.index = clamp(index, 0, Math.max(0, this.tracks.length - 1))
    this.loadedPath = this.tracks[this.index]?.path || ''
    this.playing = play
    this.position = 0
    this.emit()
    try {
      if (typeof window.DragonAndroid?.musicPlayIndex === 'function') {
        window.DragonAndroid.musicPlayIndex(this.index, play)
      } else {
        window.DragonAndroid?.musicLoad?.(this.payload(play, this.index, 0))
      }
    } catch {
      /* ignore */
    }
  }

  play(): void {
    this.playing = true
    this.emit()
    window.DragonAndroid?.musicPlay?.()
  }

  pause(): void {
    this.playing = false
    this.emit()
    window.DragonAndroid?.musicPause?.()
  }

  toggle(): void {
    if (this.playing) this.pause()
    else this.play()
  }

  next(): void {
    window.DragonAndroid?.musicNext?.()
  }

  previous(): void {
    window.DragonAndroid?.musicPrevious?.()
  }

  seek(seconds: number): void {
    const target = clamp(seconds, 0, this.duration || Number.MAX_SAFE_INTEGER)
    this.position = target
    this.emit()
    window.DragonAndroid?.musicSeek?.(Math.round(target * 1000))
  }

  setMode(mode: MusicMode): void {
    this.mode = mode
    this.emit()
    window.DragonAndroid?.musicSetMode?.(mode)
  }

  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1)
    this.emit()
    window.DragonAndroid?.musicSetVolume?.(this.volume)
  }

  stop(): void {
    this.tracks = []
    this.index = 0
    this.loadedPath = ''
    this.playing = false
    this.position = 0
    this.duration = 0
    try {
      window.DragonAndroid?.musicStop?.()
    } catch {
      /* ignore */
    }
    this.emit()
  }

  getSnapshot(): EngineSnapshot {
    return {
      playing: this.playing,
      position: this.position,
      duration: this.duration,
      index: this.index,
      volume: this.volume,
      mode: this.mode,
      loadedPath: this.loadedPath,
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => this.listeners.delete(listener)
  }

  getAnalyser(): AnalyserNode | null {
    return null
  }

  setTrackInfo(index: number, info: TrackInfo): void {
    const track = this.tracks[index]
    if (track) {
      track.title = info.title || track.title
      track.artist = info.artist || track.artist
      track.album = info.album || track.album
    }
    try {
      window.DragonAndroid?.musicUpdateMetadata?.(
        index,
        JSON.stringify({
          title: info.title,
          artist: info.artist,
          album: info.album,
          artwork: info.coverUrl.startsWith('blob:') ? track && nativeArtworkUrl(track.path) : info.coverUrl,
        }),
      )
    } catch {
      /* 元数据更新失败不影响播放 */
    }
  }
}
