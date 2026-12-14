import { dirname, thumbUrl, webdavUrl } from '../api/webdav'
import { resolveMediaSource } from '../cache/fileCache'
import type { MusicEngine } from './engine'
import type { EngineSnapshot, MusicMode, MusicTrack, TrackInfo } from './types'

type Listener = (snapshot: EngineSnapshot) => void

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export class WebMusicEngine implements MusicEngine {
  private readonly audio: HTMLAudioElement
  private tracks: MusicTrack[] = []
  private index = 0
  private mode: MusicMode = 'order'
  private volume = 1
  private position = 0
  private duration = 0
  private playing = false
  private loadedPath = ''
  private pendingPosition = 0
  private pendingPlay = false
  private readonly listeners = new Set<Listener>()
  private readonly infos = new Map<number, TrackInfo>()
  private history: number[] = []
  private audioContext: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private crossOriginFailed = false
  private sourceToken = 0
  private sourceRevoke: (() => void) | null = null

  constructor() {
    this.audio = new Audio()
    this.audio.preload = 'metadata'
    this.audio.crossOrigin = 'anonymous'
    this.bindAudio()
    this.bindMediaSession()
  }

  init(): void {
    this.emit()
  }

  private emit(): void {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }

  private bindAudio(): void {
    const audio = this.audio
    audio.addEventListener('loadedmetadata', () => {
      this.duration = Number.isFinite(audio.duration) ? audio.duration : 0
      if (this.pendingPosition > 0 && this.pendingPosition < this.duration) {
        try {
          audio.currentTime = this.pendingPosition
        } catch {
          /* 元数据还没就绪 */
        }
      }
      this.pendingPosition = 0
      if (this.pendingPlay) {
        this.pendingPlay = false
        void this.play()
      }
      this.position = audio.currentTime || 0
      this.updatePositionState()
      this.emit()
    })
    audio.addEventListener('durationchange', () => {
      this.duration = Number.isFinite(audio.duration) ? audio.duration : 0
      this.emit()
    })
    audio.addEventListener('timeupdate', () => {
      this.position = audio.currentTime || 0
      this.updatePositionState()
      this.emit()
    })
    audio.addEventListener('play', () => {
      this.playing = true
      void this.resumeContext()
      this.emit()
    })
    audio.addEventListener('pause', () => {
      this.playing = false
      this.emit()
    })
    audio.addEventListener('ended', () => this.handleEnded())
    audio.addEventListener('error', () => this.handleLoadError())
  }

  private async resumeContext(): Promise<void> {
    try {
      if (!this.audioContext) this.ensureAnalyser()
      if (this.audioContext?.state === 'suspended') await this.audioContext.resume()
    } catch {
      /* 音频上下文不可用时只影响频谱 */
    }
  }

  private releaseSource(): void {
    this.sourceRevoke?.()
    this.sourceRevoke = null
  }

  private async applyTrackSource(track: MusicTrack): Promise<void> {
    const token = ++this.sourceToken
    const source = await resolveMediaSource(
      { path: track.path, size: track.size ?? 0, modified: track.modified, type: 'file' },
      'audio',
      webdavUrl(track.path),
    )
    if (token !== this.sourceToken) {
      source.revoke()
      return
    }
    this.releaseSource()
    this.sourceRevoke = source.revoke
    this.audio.src = source.url
    this.audio.load()
    this.emit()
  }

  private handleLoadError(): void {
    const track = this.tracks[this.index]
    if (!track) return
    // 本地缓存 Blob 无法播放时退回网络地址。
    if (this.sourceRevoke && this.audio.src.startsWith('blob:')) {
      this.releaseSource()
      const resumeAt = this.pendingPosition || this.position
      const shouldPlay = this.pendingPlay || this.playing
      this.pendingPosition = resumeAt
      this.pendingPlay = shouldPlay
      this.audio.src = webdavUrl(track.path)
      this.audio.load()
      this.emit()
      return
    }
    if (!this.crossOriginFailed && this.audio.crossOrigin !== null) {
      // 打包客户端里云盘媒体是跨站的；CORS 不匹配时退回普通请求，保证能播放。
      this.crossOriginFailed = true
      const resumeAt = this.pendingPosition || this.position
      const shouldPlay = this.pendingPlay || this.playing
      this.audio.crossOrigin = null
      this.pendingPosition = resumeAt
      this.pendingPlay = shouldPlay
      this.audio.src = webdavUrl(track.path)
      this.audio.load()
      this.emit()
    }
  }

  private handleEnded(): void {
    const count = this.tracks.length
    if (!count) return
    if (this.mode === 'one') {
      this.audio.currentTime = 0
      void this.play()
      return
    }
    if (this.mode === 'shuffle') {
      const next = this.randomIndex()
      if (next >= 0) this.openTrack(next, 0, true)
      return
    }
    if (this.index + 1 < count) {
      this.openTrack(this.index + 1, 0, true)
      return
    }
    if (this.mode === 'loop') {
      this.openTrack(0, 0, true)
      return
    }
    this.playing = false
    this.position = this.duration
    this.emit()
  }

  private randomIndex(): number {
    if (this.tracks.length <= 1) return this.tracks.length ? 0 : -1
    let next = this.index
    while (next === this.index) {
      next = Math.floor(Math.random() * this.tracks.length)
    }
    return next
  }

  load(tracks: MusicTrack[], index: number, position: number, play: boolean): void {
    this.tracks = tracks
    this.history = []
    const target = clamp(index, 0, Math.max(0, tracks.length - 1))
    const track = tracks[target]
    if (!track) {
      this.stop()
      return
    }
    const sameSource = this.loadedPath === track.path && this.audio.readyState >= 1
    this.index = target
    this.loadedPath = track.path
    this.history.push(target)
    this.updateMediaSession()
    if (sameSource) {
      this.position = position
      try {
        this.audio.currentTime = position
      } catch {
        /* ignore */
      }
      if (play) void this.play()
      else this.emit()
      return
    }
    this.pendingPosition = position
    this.pendingPlay = play
    this.duration = 0
    this.position = position
    void this.applyTrackSource(track)
    this.emit()
  }

  private openTrack(index: number, position: number, play: boolean, remember = true): void {
    if (!this.tracks.length) return
    const target = clamp(index, 0, this.tracks.length - 1)
    const track = this.tracks[target]
    if (!track) return
    if (remember) this.history.push(target)
    this.index = target
    this.loadedPath = track.path
    this.pendingPosition = position
    this.pendingPlay = play
    this.position = position
    this.duration = 0
    this.updateMediaSession()
    void this.applyTrackSource(track)
    this.emit()
  }

  playIndex(index: number, play = true): void {
    this.openTrack(index, 0, play)
  }

  play(): void {
    const track = this.tracks[this.index]
    if (!track) return
    if (this.loadedPath !== track.path) {
      this.load(this.tracks, this.index, this.position, true)
      return
    }
    void this.playSafe()
  }

  private async playSafe(): Promise<void> {
    try {
      await this.audio.play()
      await this.resumeContext()
    } catch {
      this.playing = false
      this.emit()
    }
  }

  pause(): void {
    this.audio.pause()
  }

  toggle(): void {
    if (this.playing) this.pause()
    else this.play()
  }

  next(): void {
    const count = this.tracks.length
    if (!count) return
    if (this.mode === 'shuffle') {
      const next = this.randomIndex()
      if (next >= 0) this.openTrack(next, 0, true)
      return
    }
    if (this.index + 1 < count) {
      this.openTrack(this.index + 1, 0, true)
      return
    }
    if (this.mode === 'loop' || this.mode === 'one') {
      this.openTrack(0, 0, true)
      return
    }
    this.pause()
    this.position = this.duration
    this.emit()
  }

  previous(): void {
    if (!this.tracks.length) return
    if (this.audio.currentTime > 3) {
      this.seek(0)
      return
    }
    if (this.mode === 'shuffle') {
      const previous = this.history.length > 1 ? this.history[this.history.length - 2] : -1
      if (this.history.length) this.history.pop()
      const target = previous >= 0 ? previous : this.randomIndex()
      if (target >= 0) this.openTrack(target, 0, true, false)
      return
    }
    if (this.index > 0) {
      this.openTrack(this.index - 1, 0, true)
      return
    }
    if (this.mode === 'loop' || this.mode === 'one') {
      this.openTrack(this.tracks.length - 1, 0, true)
      return
    }
    this.seek(0)
  }

  seek(seconds: number): void {
    const target = clamp(seconds, 0, this.duration || Number.MAX_SAFE_INTEGER)
    this.position = target
    try {
      this.audio.currentTime = target
    } catch {
      this.pendingPosition = target
    }
    this.updatePositionState()
    this.emit()
  }

  setMode(mode: MusicMode): void {
    this.mode = mode
    if (mode !== 'shuffle') this.history = [this.index]
    this.emit()
  }

  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1)
    this.audio.volume = this.volume
    this.emit()
  }

  stop(): void {
    this.sourceToken += 1
    this.releaseSource()
    try {
      this.audio.pause()
      this.audio.removeAttribute('src')
      this.audio.load()
    } catch {
      /* ignore */
    }
    this.tracks = []
    this.index = 0
    this.loadedPath = ''
    this.playing = false
    this.position = 0
    this.duration = 0
    this.history = []
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = null
      } catch {
        /* ignore */
      }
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
    if (this.crossOriginFailed) return null
    return this.ensureAnalyser()
  }

  private ensureAnalyser(): AnalyserNode | null {
    if (this.analyser) return this.analyser
    try {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctor) return null
      const context = new Ctor()
      const source = context.createMediaElementSource(this.audio)
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.82
      source.connect(analyser)
      analyser.connect(context.destination)
      this.audioContext = context
      this.analyser = analyser
      return analyser
    } catch {
      return null
    }
  }

  setTrackInfo(index: number, info: TrackInfo): void {
    this.infos.set(index, info)
    const track = this.tracks[index]
    if (track) {
      track.title = info.title || track.title
      track.artist = info.artist || track.artist
      track.album = info.album || track.album
    }
    if (index === this.index) this.updateMediaSession()
  }

  private updateMediaSession(): void {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return
    const track = this.tracks[this.index]
    if (!track) return
    const info = this.infos.get(this.index)
    const artworkUrl = info?.coverUrl?.startsWith('blob:')
      ? thumbUrl(dirname(track.path), 512, undefined, true)
      : info?.coverUrl
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: info?.title || track.title || track.name,
        artist: info?.artist || track.artist || '',
        album: info?.album || track.album || '',
        artwork: artworkUrl
          ? [{ src: artworkUrl, sizes: '512x512', type: 'image/jpeg' }]
          : undefined,
      })
    } catch {
      /* WebView / 旧浏览器忽略 */
    }
  }

  private updatePositionState(): void {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return
    if (!Number.isFinite(this.duration) || this.duration <= 0) return
    try {
      navigator.mediaSession.setPositionState({
        duration: this.duration,
        playbackRate: this.audio.playbackRate || 1,
        position: clamp(this.position, 0, this.duration),
      })
    } catch {
      /* 某些平台不支持 */
    }
  }

  private bindMediaSession(): void {
    if (!('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => this.play()],
      ['pause', () => this.pause()],
      ['previoustrack', () => this.previous()],
      ['nexttrack', () => this.next()],
      ['seekbackward', (details) => this.seek(this.position - (details.seekOffset || 10))],
      ['seekforward', (details) => this.seek(this.position + (details.seekOffset || 10))],
      [
        'seekto',
        (details) => {
          if (typeof details.seekTime === 'number') this.seek(details.seekTime)
        },
      ],
    ]
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler)
      } catch {
        /* 平台不支持某个动作 */
      }
    }
  }
}
