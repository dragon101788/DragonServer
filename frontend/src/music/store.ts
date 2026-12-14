import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Entry } from '../api/types'
import { previewKind } from '../utils/preview'
import { getEngine } from './engine'
import { fallbackInfo } from './metadata'
import {
  MODE_ORDER,
  type EngineSnapshot,
  type MusicLyrics,
  type MusicMode,
  type MusicTrack,
  type TrackInfo,
} from './types'

function entryToTrack(entry: Entry): MusicTrack {
  const fallback = fallbackInfo(entry.name)
  return {
    path: entry.path,
    name: entry.name,
    size: entry.size,
    modified: entry.modified,
    title: fallback.title,
    artist: fallback.artist,
    album: '',
    duration: 0,
  }
}

function stemOf(name: string): string {
  return name.replace(/\.[^.]+$/, '').toLowerCase()
}

interface MusicState {
  tracks: MusicTrack[]
  index: number
  mode: MusicMode
  volume: number
  playing: boolean
  position: number
  duration: number
  open: boolean
  pip: boolean
  onlineLyrics: boolean
  /** 元数据缓存（不持久化）。 */
  info: Record<string, TrackInfo>
  lyrics: MusicLyrics | null
  /** 同目录 .lrc 的路径（不持久化）；没有时按同名 .lrc 猜测。 */
  lrcPaths: Record<string, string>

  playEntries: (entries: Entry[], startPath?: string) => void
  playIndex: (index: number) => void
  toggle: () => void
  next: () => void
  previous: () => void
  seek: (seconds: number) => void
  setMode: (mode: MusicMode) => void
  cycleMode: () => void
  setVolume: (volume: number) => void
  setOpen: (open: boolean) => void
  setPip: (pip: boolean) => void
  setOnlineLyrics: (enabled: boolean) => void
  setInfo: (path: string, info: TrackInfo) => void
  setLyrics: (lyrics: MusicLyrics | null) => void
  applyEngine: (snapshot: EngineSnapshot) => void
  stop: () => void
}

export const useMusicStore = create<MusicState>()(
  persist(
    (set, get) => ({
      tracks: [],
      index: 0,
      mode: 'order',
      volume: 1,
      playing: false,
      position: 0,
      duration: 0,
      open: false,
      pip: false,
      onlineLyrics: true,
      info: {},
      lyrics: null,
      lrcPaths: {},

      playEntries: (entries, startPath) => {
        const audio = entries.filter((entry) => previewKind(entry) === 'audio')
        if (startPath && !audio.some((entry) => entry.path === startPath)) {
          const extra = entries.find((entry) => entry.path === startPath && entry.type === 'file')
          if (extra) audio.unshift(extra)
        }
        if (!audio.length) return
        const tracks = audio.map(entryToTrack)
        const lrcPaths: Record<string, string> = {}
        for (const entry of audio) {
          const stem = stemOf(entry.name)
          const lrc = entries.find(
            (item) =>
              item.type === 'file' &&
              item.name.toLowerCase() === `${stem}.lrc`,
          )
          if (lrc) lrcPaths[entry.path] = lrc.path
        }
        let index = startPath ? tracks.findIndex((track) => track.path === startPath) : 0
        if (index < 0) index = 0
        const current = tracks[index]
        const previousPath = get().tracks[get().index]?.path
        set({
          tracks,
          index,
          lrcPaths,
          lyrics: previousPath === current?.path ? get().lyrics : null,
          open: true,
          pip: false,
          playing: true,
          position: 0,
          duration: 0,
        })
        getEngine().load(tracks, index, 0, true)
      },

      playIndex: (index) => {
        const { tracks } = get()
        if (!tracks.length) return
        const target = Math.max(0, Math.min(index, tracks.length - 1))
        set({ index: target, open: true, pip: false, position: 0, lyrics: null })
        getEngine().playIndex(target, true)
      },

      toggle: () => {
        const { tracks, index, position } = get()
        if (!tracks.length) return
        const engine = getEngine()
        const snapshot = engine.getSnapshot()
        if (!snapshot.loadedPath) {
          engine.load(tracks, index, position, true)
          set({ playing: true })
          return
        }
        engine.toggle()
      },

      next: () => getEngine().next(),
      previous: () => getEngine().previous(),

      seek: (seconds) => {
        set({ position: Math.max(0, seconds) })
        getEngine().seek(seconds)
      },

      setMode: (mode) => {
        set({ mode })
        getEngine().setMode(mode)
      },

      cycleMode: () => {
        const current = get().mode
        const next = MODE_ORDER[(MODE_ORDER.indexOf(current) + 1) % MODE_ORDER.length]
        get().setMode(next)
      },

      setVolume: (volume) => {
        const value = Math.max(0, Math.min(1, volume))
        set({ volume: value })
        getEngine().setVolume(value)
      },

      setOpen: (open) => set({ open, pip: false }),
      setPip: (pip) => set({ pip }),
      setOnlineLyrics: (onlineLyrics) => set({ onlineLyrics }),

      setInfo: (path, info) => {
        set((state) => ({ info: { ...state.info, [path]: info } }))
        const index = get().tracks.findIndex((track) => track.path === path)
        if (index >= 0) {
          set((state) => {
            const tracks = state.tracks.slice()
            const track = tracks[index]
            if (track) {
              tracks[index] = {
                ...track,
                title: info.title || track.title,
                artist: info.artist || track.artist,
                album: info.album || track.album,
              }
            }
            return { tracks }
          })
          getEngine().setTrackInfo(index, info)
        }
      },

      setLyrics: (lyrics) => set({ lyrics }),

      applyEngine: (snapshot) =>
        set((state) => ({
          playing: snapshot.playing,
          position: snapshot.position,
          duration: snapshot.duration,
          // 引擎还没装载时（例如刚启动的 Web 端）不要用它默认的 0 号曲目覆盖持久化选择。
          index: snapshot.loadedPath ? snapshot.index : state.index,
          mode: snapshot.loadedPath ? snapshot.mode : state.mode,
          volume: snapshot.loadedPath ? snapshot.volume : state.volume,
        })),

      stop: () => {
        getEngine().stop()
        set({
          tracks: [],
          index: 0,
          playing: false,
          position: 0,
          duration: 0,
          open: false,
          pip: false,
          lyrics: null,
          lrcPaths: {},
        })
      },
    }),
    {
      name: 'dragon.music',
      version: 1,
      partialize: (state) => ({
        tracks: state.tracks,
        index: state.index,
        mode: state.mode,
        volume: state.volume,
        onlineLyrics: state.onlineLyrics,
      }),
    },
  ),
)
