import { AndroidMusicEngine } from './androidEngine'
import { WebMusicEngine } from './webEngine'
import type { EngineSnapshot, MusicMode, MusicTrack, TrackInfo } from './types'

export interface MusicEngine {
  init(): void
  load(tracks: MusicTrack[], index: number, position: number, play: boolean): void
  playIndex(index: number, play?: boolean): void
  play(): void
  pause(): void
  toggle(): void
  next(): void
  previous(): void
  seek(seconds: number): void
  setMode(mode: MusicMode): void
  setVolume(volume: number): void
  stop(): void
  getSnapshot(): EngineSnapshot
  subscribe(listener: (snapshot: EngineSnapshot) => void): () => void
  /** Web 端真实频谱；安卓原生播放没有，返回 null。 */
  getAnalyser(): AnalyserNode | null
  /** 元数据解析完成后同步给 MediaSession / 原生通知。 */
  setTrackInfo(index: number, info: TrackInfo): void
}

export function hasNativeMusic(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.DragonAndroid?.musicLoad === 'function' &&
    typeof window.DragonAndroid?.musicGetState === 'function'
  )
}

let instance: MusicEngine | null = null

export function getEngine(): MusicEngine {
  if (!instance) {
    instance = hasNativeMusic() ? new AndroidMusicEngine() : new WebMusicEngine()
  }
  return instance
}
