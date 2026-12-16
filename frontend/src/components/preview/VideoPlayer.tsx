import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Artplayer from 'artplayer'
import {
  FastForward,
  Minus,
  Pause,
  Play,
  Plus,
  Proportions,
  Rewind,
  RotateCw,
  Settings,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react'
import './videoPlayer.css'

export interface VideoPlayerEntry {
  name: string
  path: string
  size?: number
  modified?: string
}

export interface VideoPlayerSource {
  url: string
  revoke: () => void
}

export interface VideoPlayerSubtitle {
  url: string
  type: 'vtt' | 'srt' | 'ass'
  label: string
}

export interface VideoPlayerProps {
  entry: VideoPlayerEntry
  /** 同目录可切换的视频列表，至少包含当前视频。 */
  entries: VideoPlayerEntry[]
  resolveSource: (entry: VideoPlayerEntry) => Promise<VideoPlayerSource>
  resolvePoster?: (entry: VideoPlayerEntry) => string | undefined
  subtitles?: VideoPlayerSubtitle[]
  onSelect?: (entry: VideoPlayerEntry) => void
  /** 传入后才显示删除按钮；具体确认和删除逻辑由调用方实现。 */
  onDelete?: (entry: VideoPlayerEntry) => void | Promise<void>
  onPipChange?: (active: boolean) => void
  onClose?: () => void
  /** 移动端也显示右上角关闭按钮（浏览器场景没有系统返回键）。 */
  alwaysShowClose?: boolean
  allowDownload?: boolean
  /** 嵌入页面播放（例如分享页的影音视图），不再铺满全屏。 */
  embedded?: boolean
  /** 传入后按 `${prefix}:${entry.path}` 在本地记录并恢复播放进度。 */
  resumeKeyPrefix?: string
}

const PREV_VIDEO_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="19 20 9 12 19 4 19 20"></polygon><line x1="5" y1="19" x2="5" y2="5"></line></svg>'

const NEXT_VIDEO_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line></svg>'

const SHUFFLE_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.2-8.6c.8-1.1 2-1.7 3.3-1.7H22"></path><path d="m18 2 4 4-4 4"></path><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"></path><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"></path><path d="m18 14 4 4-4 4"></path></svg>'

const DELETE_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="m19 6-1 14H6L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path></svg>'

const ROTATE_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M16.48 2.52c3.27 1.55 5.61 4.72 5.97 8.48h1.5C23.44 4.84 18.29 0 12 0l-.66.03 3.81 3.81 1.33-1.32zM10.23 1.75c-.59-.59-1.54-.59-2.12 0L1.75 8.11c-.59.59-.59 1.54 0 2.12l12.02 12.02c.59.59 1.54.59 2.12 0l6.36-6.36c.59-.59.59-1.54 0-2.12L10.23 1.75zm4.6 19.44L2.81 9.17l6.36-6.36 12.02 12.02-6.36 6.36zM7.52 21.48C4.25 19.94 1.91 16.76 1.55 13H.05C.56 19.16 5.71 24 12 24l.66-.03-3.81-3.81-1.33 1.32z"/></svg>'

const SHUFFLE_STORAGE_KEY = 'dragon.videoShuffle'
const END_ACTION_STORAGE_KEY = 'dragon.videoEndAction'

type EndAction = 'stop' | 'next' | 'loop'

const END_ACTION_OPTIONS: { value: EndAction; label: string }[] = [
  { value: 'stop', label: '停止' },
  { value: 'next', label: '自动下一个' },
  { value: 'loop', label: '单个循环' },
]

const IS_MOBILE_DEVICE =
  typeof navigator !== 'undefined' &&
  (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(
    navigator.userAgent,
  ) ||
    window.matchMedia?.('(pointer: coarse)').matches)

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

function loadEndAction(): EndAction {
  try {
    const value = localStorage.getItem(END_ACTION_STORAGE_KEY)
    if (value === 'stop' || value === 'next' || value === 'loop') return value
  } catch {
    /* ignore */
  }
  return 'next'
}

function saveEndAction(value: EndAction): void {
  try {
    localStorage.setItem(END_ACTION_STORAGE_KEY, value)
  } catch {
    /* ignore */
  }
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`
}

function progressStorageKey(prefix: string, path: string): string {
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

function subtitleOption(track: VideoPlayerSubtitle | undefined) {
  if (!track) return null
  return {
    url: track.url,
    type: track.type,
    name: track.label,
    encoding: 'utf-8',
    style: {
      color: '#fff',
      fontSize: '22px',
      textShadow: '0 2px 4px rgba(0, 0, 0, .85)',
    },
  }
}

export function VideoPlayer({
  entry,
  entries,
  resolveSource,
  resolvePoster,
  subtitles = [],
  onSelect,
  onDelete,
  onPipChange,
  onClose,
  alwaysShowClose = false,
  allowDownload = true,
  embedded = false,
  resumeKeyPrefix,
}: VideoPlayerProps) {
  const [pipActive, setPipActive] = useState(false)
  const [rotated, setRotated] = useState(false)
  // 移动端点按屏幕后，和「锁屏」按钮同层出现的大号透明快捷按钮。
  const [quickActionsVisible, setQuickActionsVisible] = useState(false)
  const [shuffleOn, setShuffleOn] = useState(loadShuffle)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [aspectRatio, setAspectRatio] = useState('default')
  const [playing, setPlaying] = useState(false)
  // 原生 App：横屏使用系统横屏，背光使用 WindowManager；浏览器里没有这两个桥。
  const nativeOrientation =
    typeof window !== 'undefined' &&
    typeof window.DragonAndroid?.setOrientation === 'function'
  const nativeBrightness =
    typeof window !== 'undefined' &&
    typeof window.DragonAndroid?.setBrightness === 'function'
  const rotatedRef = useRef(false)
  const wasPipActiveRef = useRef(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const gestureHintRef = useRef<HTMLDivElement>(null)
  const zoomRef = useRef(1)
  const brightnessRef = useRef(1)
  const rotateControlRef = useRef<HTMLElement | null>(null)
  const artRef = useRef<Artplayer | null>(null)
  const loadedPathRef = useRef(entry.path)
  const [initialSource, setInitialSource] = useState<string | null>(null)
  const initialRevokeRef = useRef<(() => void) | null>(null)
  const switchTokenRef = useRef(0)
  const switchRevokeRef = useRef<(() => void) | null>(null)
  const shuffleRef = useRef(loadShuffle())
  const endActionRef = useRef<EndAction>(loadEndAction())
  const previousControlRef = useRef<HTMLElement | null>(null)
  const nextControlRef = useRef<HTMLElement | null>(null)
  const shuffleControlRef = useRef<HTMLElement | null>(null)
  const resumePrefixRef = useRef(resumeKeyPrefix)
  resumePrefixRef.current = resumeKeyPrefix
  const restoredPathRef = useRef<string | null>(null)
  const lastSavedRef = useRef(0)
  const resumeMarkerRef = useRef<HTMLElement | null>(null)
  const subtitlesRef = useRef(subtitles)
  subtitlesRef.current = subtitles
  const subtitlesKey = subtitles.map((track) => `${track.label}|${track.type}|${track.url}`).join('\n')

  const videoEntries = useMemo(() => {
    const list = [...entries]
    if (!list.some((item) => item.path === entry.path)) list.unshift(entry)
    return list
  }, [entries, entry])

  const currentIndex = Math.max(
    0,
    videoEntries.findIndex((item) => item.path === entry.path),
  )
  const hasSiblings = videoEntries.length > 1
  const previousVideo = currentIndex > 0 ? videoEntries[currentIndex - 1] : null
  const nextVideo =
    currentIndex < videoEntries.length - 1 ? videoEntries[currentIndex + 1] : null
  const canPrevious = hasSiblings && (shuffleOn || Boolean(previousVideo))
  const canNext = hasSiblings && (shuffleOn || Boolean(nextVideo))

  const stateRef = useRef({
    entry,
    videoEntries,
    previousVideo,
    nextVideo,
    hasSiblings,
    onSelect,
    onDelete,
    onClose,
    onPipChange,
  })

  useEffect(() => {
    stateRef.current = {
      entry,
      videoEntries,
      previousVideo,
      nextVideo,
      hasSiblings,
      onSelect,
      onDelete,
      onClose,
      onPipChange,
    }
  })

  const syncNavAvailability = useCallback(() => {
    const state = stateRef.current
    const canPrevious = state.hasSiblings
      ? shuffleRef.current || Boolean(state.previousVideo)
      : false
    const canNext = state.hasSiblings
      ? shuffleRef.current || Boolean(state.nextVideo)
      : false

    if (previousControlRef.current) {
      previousControlRef.current.style.opacity = canPrevious ? '' : '0.35'
      previousControlRef.current.style.pointerEvents = canPrevious ? '' : 'none'
    }
    if (nextControlRef.current) {
      nextControlRef.current.style.opacity = canNext ? '' : '0.35'
      nextControlRef.current.style.pointerEvents = canNext ? '' : 'none'
    }
  }, [])

  const syncShuffleState = useCallback(() => {
    const control = shuffleControlRef.current
    if (!control) return
    control.style.display = stateRef.current.hasSiblings ? '' : 'none'
    control.style.color = shuffleRef.current ? '#4c9aff' : ''
    control.setAttribute('aria-pressed', String(shuffleRef.current))
  }, [])

  const pickRandom = useCallback(() => {
    const state = stateRef.current
    const pool = state.videoEntries.filter((item) => item.path !== state.entry.path)
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null
  }, [])

  const goPrevious = useCallback(() => {
    const state = stateRef.current
    if (shuffleRef.current) {
      const target = pickRandom()
      if (target) state.onSelect?.(target)
      return
    }
    if (state.previousVideo) state.onSelect?.(state.previousVideo)
  }, [pickRandom])

  const goNext = useCallback(() => {
    const state = stateRef.current
    if (shuffleRef.current) {
      const target = pickRandom()
      if (target) state.onSelect?.(target)
      return
    }
    if (state.nextVideo) state.onSelect?.(state.nextVideo)
  }, [pickRandom])

  const toggleShuffle = useCallback(() => {
    shuffleRef.current = !shuffleRef.current
    saveShuffle(shuffleRef.current)
    setShuffleOn(shuffleRef.current)
    syncShuffleState()
    syncNavAvailability()
  }, [syncNavAvailability, syncShuffleState])

  const toggleRotate = useCallback(() => {
    const next = !rotatedRef.current
    rotatedRef.current = next
    setRotated(next)
    window.DragonAndroid?.setOrientation?.(next ? 'landscape' : 'portrait')
  }, [])

  const seekBy = useCallback((delta: number) => {
    const art = artRef.current
    if (!art) return
    const duration = Number.isFinite(art.duration) ? art.duration : art.video.duration || 0
    art.seek = Math.max(0, Math.min(duration || Infinity, art.currentTime + delta))
    art.notice.show = `${delta > 0 ? '快进' : '快退'} ${Math.abs(delta)} 秒`
  }, [])

  const changeSpeed = useCallback((delta: number) => {
    const art = artRef.current
    if (!art) return
    const current = Number(art.playbackRate) || 1
    const next = Math.min(3, Math.max(0.25, Math.round((current + delta) * 100) / 100))
    art.playbackRate = next
    art.notice.show = `倍速 ${next}×`
  }, [])

  // 移动端隐藏了底部传统控制条，播放/暂停和设置入口改由浮动按钮提供。
  const togglePlay = useCallback(() => {
    artRef.current?.toggle()
  }, [])

  const toggleSettings = useCallback(() => {
    artRef.current?.setting.toggle()
  }, [])

  const cycleAspectRatio = useCallback(() => {
    const art = artRef.current
    if (!art) return
    const ratios = ['default', '16:9', '4:3'] as const
    const current = ratios.find((item) => item === art.aspectRatio) ?? 'default'
    const next = ratios[(ratios.indexOf(current) + 1) % ratios.length]
    art.aspectRatio = next
    art.notice.show = `画面比例 ${next === 'default' ? '自适应' : next}`
  }, [])

  const handleDelete = useCallback(() => {
    const state = stateRef.current
    if (!state.onDelete) return
    void state.onDelete(state.entry)
  }, [])

  const clearResumeMarker = useCallback(() => {
    resumeMarkerRef.current?.remove()
    resumeMarkerRef.current = null
  }, [])

  const saveCurrentProgress = useCallback((pathOverride?: string) => {
    const prefix = resumePrefixRef.current
    if (!prefix) return
    const art = artRef.current
    if (!art) return
    const path = pathOverride ?? stateRef.current.entry.path
    const duration = Number(art.video.duration) || Number(art.duration)
    const current = Number(art.currentTime)
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current)) return
    const key = progressStorageKey(prefix, path)
    if (art.video.ended || current < 3 || current >= duration - 3) {
      writeProgress(key, 0)
    } else {
      writeProgress(key, current)
      lastSavedRef.current = Date.now()
    }
  }, [])

  const restoreProgress = useCallback((art: Artplayer) => {
    const prefix = resumePrefixRef.current
    if (!prefix) return
    const path = stateRef.current.entry.path
    if (restoredPathRef.current === path) return
    const duration = Number(art.video.duration) || Number(art.duration)
    if (!Number.isFinite(duration) || duration <= 0) return
    restoredPathRef.current = path
    const key = progressStorageKey(prefix, path)
    const saved = readProgress(key)
    if (saved < 3 || saved >= duration - 3) {
      if (saved) writeProgress(key, 0)
      return
    }
    try {
      art.currentTime = saved
    } catch {
      return
    }
    clearResumeMarker()
    const progressEl = containerRef.current?.querySelector('.art-progress')
    if (progressEl instanceof HTMLElement) {
      const marker = document.createElement('span')
      marker.className = 'dragon-resume-marker'
      marker.title = `上次看到 ${formatClock(saved)}`
      marker.style.left = `${Math.min(100, Math.max(0, (saved / duration) * 100))}%`
      progressEl.appendChild(marker)
      resumeMarkerRef.current = marker
    }
    art.notice.show = `已从上次进度 ${formatClock(saved)} 继续播放`
  }, [clearResumeMarker])

  const applySubtitleSetting = useCallback((art: Artplayer, tracks: VideoPlayerSubtitle[]) => {
    try {
      if (art.setting.find('dragon-subtitle')) art.setting.remove('dragon-subtitle')
    } catch {
      /* ignore */
    }
    if (tracks.length <= 1) return
    art.setting.add({
      name: 'dragon-subtitle',
      html: '字幕',
      selector: tracks.map((track, index) => ({
        html: track.label,
        default: index === 0,
        onClick: () => {
          void art.subtitle.init({
            url: track.url,
            type: track.type,
            name: track.label,
            encoding: 'utf-8',
            style: {
              color: '#fff',
              fontSize: '22px',
              textShadow: '0 2px 4px rgba(0, 0, 0, .85)',
            },
          })
        },
      })),
    })
  }, [])

  // 首次播放前先检查本地缓存（命中则用 blob URL 离线播放，未命中后台预热）。
  useEffect(() => {
    let cancelled = false
    const initialEntry = stateRef.current.entry
    void resolveSource(initialEntry).then((source) => {
      if (cancelled) {
        source.revoke()
        return
      }
      initialRevokeRef.current = source.revoke
      setInitialSource(source.url)
    })
    return () => {
      cancelled = true
      switchTokenRef.current += 1
      initialRevokeRef.current?.()
      initialRevokeRef.current = null
      switchRevokeRef.current?.()
      switchRevokeRef.current = null
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 创建 ArtPlayer 只做一次；切换视频通过 switchUrl 复用 video 元素，
  // 这样画中画窗口不会因为切换视频而关闭。
  useEffect(() => {
    if (!initialSource) return
    const container = containerRef.current
    if (!container) return

    const initial = stateRef.current
    const firstSubtitle = subtitleOption(subtitles[0])
    const moreVideoAttr: Record<string, unknown> = {}
    if (IS_MOBILE_DEVICE) moreVideoAttr.disablePictureInPicture = true
    if (!allowDownload) moreVideoAttr.controlsList = 'nodownload'

    const art = new Artplayer({
      container,
      url: initialSource,
      poster: resolvePoster?.(initial.entry),
      theme: '#165DFF',
      lang: 'zh-cn',
      volume: 0.8,
      autoplay: true,
      playsInline: true,
      autoSize: false,
      autoMini: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      flip: true,
      hotkey: true,
      pip: !IS_MOBILE_DEVICE,
      mutex: true,
      backdrop: true,
      fullscreen: embedded || !IS_MOBILE_DEVICE,
      fullscreenWeb: false,
      miniProgressBar: true,
      autoPlayback: true,
      airplay: true,
      subtitleOffset: true,
      gesture: true,
      fastForward: true,
      autoOrientation: true,
      lock: true,
      screenshot: false,
      contextmenu: [],
      ...(Object.keys(moreVideoAttr).length ? { moreVideoAttr } : {}),
      ...(firstSubtitle ? { subtitle: firstSubtitle } : {}),
    })
    artRef.current = art
    art.video.loop = endActionRef.current === 'loop'
    setPlaybackRate(art.playbackRate)
    art.on('video:ratechange', () => setPlaybackRate(art.playbackRate))
    setAspectRatio(art.aspectRatio)
    art.on('aspectRatio', (value) => setAspectRatio(value))
    setPlaying(art.playing)
    art.on('play', () => setPlaying(true))
    art.on('pause', () => setPlaying(false))
    art.on('video:loadedmetadata', () => restoreProgress(art))
    art.on('video:timeupdate', () => {
      if (!resumePrefixRef.current || art.video.paused) return
      if (Date.now() - lastSavedRef.current > 4000) saveCurrentProgress()
    })
    art.on('video:pause', () => saveCurrentProgress())
    window.setTimeout(() => {
      if (artRef.current === art && art.video.readyState >= 1) restoreProgress(art)
    }, 0)

    // 快捷按钮跟随 ArtPlayer 控件层（点按屏幕）显示；锁屏/设置面板打开时不用。
    art.on('control', (state) => {
      setQuickActionsVisible(state && !art.isLock && !art.setting.show)
    })
    art.on('setting', (state) => {
      setQuickActionsVisible(!state && art.controls.show && !art.isLock)
    })
    art.on('lock', (locked) => {
      setQuickActionsVisible(!locked && art.controls.show && !art.setting.show)
    })

    art.setting.add({
      name: 'dragon-end-action',
      html: '播放结束',
      tooltip: '播放结束后停止、播放下一个或循环当前视频',
      selector: END_ACTION_OPTIONS.map((option) => ({
        html: option.label,
        value: option.value,
        default: endActionRef.current === option.value,
      })),
      onSelect: (item) => {
        const action = ((item.value as EndAction) || 'next') as EndAction
        endActionRef.current = action
        saveEndAction(action)
        art.video.loop = action === 'loop'
        const label =
          END_ACTION_OPTIONS.find((option) => option.value === action)?.label ?? ''
        art.notice.show = `播放结束：${label}`
        if (action === 'loop' && art.video.ended) {
          art.currentTime = 0
          void art.play().catch(() => {})
        }
      },
    })

    art.on('video:ended', () => {
      if (resumePrefixRef.current) {
        writeProgress(progressStorageKey(resumePrefixRef.current, stateRef.current.entry.path), 0)
      }
      clearResumeMarker()
      const action = endActionRef.current
      if (action === 'loop') {
        // 正常由 video.loop 原生循环；这里兜底处理浏览器未循环的情况。
        art.currentTime = 0
        void art.play().catch(() => {})
        return
      }
      if (action === 'next') {
        const state = stateRef.current
        if (shuffleRef.current || state.nextVideo) goNext()
      }
    })

    applySubtitleSetting(art, subtitlesRef.current)

    if (stateRef.current.onDelete) {
      art.controls.add({
        name: 'dragon-delete-video',
        position: 'right',
        index: 15,
        html: DELETE_ICON,
        tooltip: '删除视频',
        click: handleDelete,
      })
    }

    art.controls.add({
      name: 'dragon-prev-video',
      position: 'left',
      index: 5,
      html: PREV_VIDEO_ICON,
      tooltip: '上一个视频（PageUp / Shift+←）',
      mounted: (element) => {
        previousControlRef.current = element
        syncNavAvailability()
      },
      click: goPrevious,
    })
    art.controls.add({
      name: 'dragon-next-video',
      position: 'left',
      index: 15,
      html: NEXT_VIDEO_ICON,
      tooltip: '下一个视频（PageDown / Shift+→）',
      mounted: (element) => {
        nextControlRef.current = element
        syncNavAvailability()
      },
      click: goNext,
    })
    art.controls.add({
      name: 'dragon-shuffle',
      position: 'right',
      index: 25,
      html: SHUFFLE_ICON,
      tooltip: '随机播放开关',
      mounted: (element) => {
        shuffleControlRef.current = element
        syncShuffleState()
      },
      click: toggleShuffle,
    })

    if (IS_MOBILE_DEVICE && nativeOrientation) {
      art.controls.add({
        name: 'dragon-rotate',
        position: 'right',
        index: 55,
        html: ROTATE_ICON,
        tooltip: '横屏/竖屏播放',
        mounted: (element) => {
          rotateControlRef.current = element
          element.style.color = rotatedRef.current ? '#4c9aff' : ''
        },
        click: toggleRotate,
      })
    }

    let wheelHintTimer: number | undefined

    const handleWheel = (event: WheelEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.art-settings, .art-setting-panel')) return
      event.preventDefault()
      const step = event.deltaY < 0 ? 0.05 : -0.05
      art.volume = Math.min(1, Math.max(0, art.volume + step))
      // 桌面端滚轮调音量时，复用播放器中央的提示浮层。
      const hint = gestureHintRef.current
      if (hint) {
        hint.textContent = `音量 ${Math.round(art.volume * 100)}%`
        hint.classList.add('dragon-visible')
        window.clearTimeout(wheelHintTimer)
        wheelHintTimer = window.setTimeout(() => {
          hint.classList.remove('dragon-visible')
        }, 600)
      }
    }
    container.addEventListener('wheel', handleWheel, { passive: false })

    // ---- 触摸手势：左半屏上下=亮度，右半屏上下=音量，双指=缩放 ----
    type GestureMode = 'none' | 'horizontal' | 'vertical' | 'pinch'
    let gestureMode: GestureMode = 'none'
    let touchStartX = 0
    let touchStartY = 0
    let touchStartVolume = 0
    let touchStartBrightness = 1
    let pinchStartDistance = 0
    let pinchStartScale = 1
    let hintTimer: number | undefined

    const showGestureHint = (text: string) => {
      const hint = gestureHintRef.current
      if (!hint) return
      hint.textContent = text
      hint.classList.add('dragon-visible')
      window.clearTimeout(hintTimer)
    }

    const hideGestureHint = (delay = 600) => {
      window.clearTimeout(hintTimer)
      hintTimer = window.setTimeout(() => {
        gestureHintRef.current?.classList.remove('dragon-visible')
      }, delay)
    }

    const applyZoom = (scale: number) => {
      zoomRef.current = scale
      art.video.style.transformOrigin = 'center center'
      art.video.style.transform = scale === 1 ? '' : `scale(${scale})`
    }

    if (nativeBrightness) {
      const initial = Number(window.DragonAndroid?.getBrightness?.() ?? 0.5)
      if (Number.isFinite(initial)) {
        brightnessRef.current = Math.min(1, Math.max(0.01, initial))
      }
    }

    const applyBrightness = (value: number) => {
      brightnessRef.current = value
      if (nativeBrightness) {
        // 原生 App：调窗口背光，和系统亮度滑杆一致；退出播放器时恢复。
        window.DragonAndroid?.setBrightness?.(value)
      } else {
        art.video.style.filter = `brightness(${value})`
      }
    }

    const touchDistance = (a: Touch, b: Touch) =>
      Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)

    const isControlTouch = (target: EventTarget | null) =>
      target instanceof Element &&
      Boolean(
        target.closest(
          '.art-controls, .art-progress, .art-setting-panel, .art-contextmenus, .art-layers',
        ),
      )

    const handleGestureStart = (event: TouchEvent) => {
      if (isControlTouch(event.target)) {
        gestureMode = 'none'
        return
      }
      if (event.touches.length >= 2) {
        gestureMode = 'pinch'
        pinchStartDistance = touchDistance(event.touches[0], event.touches[1]) || 1
        pinchStartScale = zoomRef.current
        event.preventDefault()
        event.stopPropagation()
        showGestureHint(`缩放 ${pinchStartScale.toFixed(1)}×`)
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      gestureMode = 'none'
      touchStartX = touch.clientX
      touchStartY = touch.clientY
      touchStartVolume = art.volume
      touchStartBrightness = brightnessRef.current
    }

    const handleGestureMove = (event: TouchEvent) => {
      if (event.touches.length >= 2) {
        if (gestureMode !== 'pinch') {
          gestureMode = 'pinch'
          pinchStartDistance = touchDistance(event.touches[0], event.touches[1]) || 1
          pinchStartScale = zoomRef.current
        }
        event.preventDefault()
        event.stopPropagation()
        const scale = Math.min(
          4,
          Math.max(
            1,
            pinchStartScale *
              (touchDistance(event.touches[0], event.touches[1]) / pinchStartDistance),
          ),
        )
        applyZoom(scale)
        showGestureHint(`缩放 ${scale.toFixed(1)}×`)
        return
      }
      if (gestureMode === 'pinch') return
      const touch = event.touches[0]
      if (!touch) return
      const dx = touch.clientX - touchStartX
      const dy = touch.clientY - touchStartY
      if (gestureMode === 'none') {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        gestureMode = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'horizontal' : 'vertical'
      }
      if (gestureMode === 'horizontal') return
      event.preventDefault()
      event.stopPropagation()
      const height = container.clientHeight || 1
      const ratio = -dy / (height * 0.65)
      if (touchStartX < container.clientWidth / 2) {
        const min = nativeBrightness ? 0.01 : 0.15
        const max = nativeBrightness ? 1 : 2
        const value = Math.min(
          max,
          Math.max(min, touchStartBrightness + ratio * (nativeBrightness ? 1 : 1.2)),
        )
        applyBrightness(value)
        showGestureHint(`亮度 ${Math.round(value * 100)}%`)
      } else {
        const value = Math.min(1, Math.max(0, touchStartVolume + ratio))
        art.volume = value
        showGestureHint(`音量 ${Math.round(value * 100)}%`)
      }
    }

    const handleGestureEnd = (event: TouchEvent) => {
      if (event.touches.length > 0) return
      gestureMode = 'none'
      hideGestureHint()
    }

    container.addEventListener('touchstart', handleGestureStart, {
      passive: false,
      capture: true,
    })
    container.addEventListener('touchmove', handleGestureMove, {
      passive: false,
      capture: true,
    })
    container.addEventListener('touchend', handleGestureEnd)
    container.addEventListener('touchcancel', handleGestureEnd)

    art.on('pip', (active) => {
      if (active) {
        wasPipActiveRef.current = true
        setPipActive(true)
        stateRef.current.onPipChange?.(true)
        return
      }

      if (!wasPipActiveRef.current) return
      wasPipActiveRef.current = false
      // 用户关闭画中画窗口时，直接把查看器关掉，不回到全屏播放界面。
      // 给切换视频一个短暂的缓冲，避免 switchUrl 过程中的瞬时 false 误关。
      window.setTimeout(() => {
        if (document.pictureInPictureElement) {
          setPipActive(true)
          return
        }
        stateRef.current.onPipChange?.(false)
        stateRef.current.onClose?.()
      }, 250)
    })

    art.hotkey.add('Escape', () => {
      if (!document.fullscreenElement) stateRef.current.onClose?.()
    })

    return () => {
      container.removeEventListener('wheel', handleWheel)
      window.clearTimeout(wheelHintTimer)
      window.clearTimeout(hintTimer)
      container.removeEventListener('touchstart', handleGestureStart, true)
      container.removeEventListener('touchmove', handleGestureMove, true)
      container.removeEventListener('touchend', handleGestureEnd)
      container.removeEventListener('touchcancel', handleGestureEnd)
      if (nativeOrientation && rotatedRef.current) {
        window.DragonAndroid?.setOrientation?.('auto')
      }
      if (nativeBrightness) {
        window.DragonAndroid?.resetBrightness?.()
      }
      stateRef.current.onPipChange?.(false)
      saveCurrentProgress()
      clearResumeMarker()
      art.destroy(false)
      artRef.current = null
    }
    // 首次来源就绪后初始化一次；动态数据通过 stateRef 读取
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSource])

  // 当前目录切换视频时复用同一个 video 元素，画中画可继续跟随。
  useEffect(() => {
    const art = artRef.current
    if (!art) return

    if (loadedPathRef.current !== entry.path) {
      saveCurrentProgress(loadedPathRef.current)
      clearResumeMarker()
      restoredPathRef.current = null
      lastSavedRef.current = 0
      loadedPathRef.current = entry.path
      const poster = resolvePoster?.(entry)
      if (poster !== undefined) art.poster = poster
      // 切换视频时取消缩放，亮度/音量保持当前值。
      zoomRef.current = 1
      art.video.style.transform = ''
      // 复用 video 元素时保持当前的结束行为（原生循环属性）。
      art.video.loop = endActionRef.current === 'loop'
      const token = ++switchTokenRef.current
      void resolveSource(entry).then((source) => {
        if (token !== switchTokenRef.current) {
          source.revoke()
          return
        }
        switchRevokeRef.current?.()
        switchRevokeRef.current = source.revoke
        void art
          .switchUrl(source.url)
          .then(() => {
            restoreProgress(art)
            return art.play().catch(() => {})
          })
          .catch(() => {})
      })

      const tracks = subtitlesRef.current
      applySubtitleSetting(art, tracks)
      const firstSubtitle = tracks[0]
      if (firstSubtitle) {
        void art.subtitle.init({
          url: firstSubtitle.url,
          type: firstSubtitle.type,
          name: firstSubtitle.label,
          encoding: 'utf-8',
          style: {
            color: '#fff',
            fontSize: '22px',
            textShadow: '0 2px 4px rgba(0, 0, 0, .85)',
          },
        })
      } else {
        try {
          art.subtitle.url = ''
        } catch {
          /* ignore */
        }
      }
    } else {
      applySubtitleSetting(art, subtitlesRef.current)
    }

    syncNavAvailability()
    syncShuffleState()
  }, [
    entry.path,
    subtitlesKey,
    resolvePoster,
    resolveSource,
    syncNavAvailability,
    syncShuffleState,
    applySubtitleSetting,
    clearResumeMarker,
    restoreProgress,
    saveCurrentProgress,
  ])

  useEffect(() => {
    if (rotateControlRef.current) {
      rotateControlRef.current.style.color = rotated ? '#4c9aff' : ''
    }
  }, [rotated])

  useEffect(() => {
    if (pipActive || embedded) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [pipActive, embedded])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (pipActive) return
      const target = event.target as HTMLElement | null
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (typing) return
      if (event.key === 'Escape' && !document.fullscreenElement) {
        onClose?.()
      } else if (event.key === 'PageUp' || (event.shiftKey && event.key === 'ArrowLeft')) {
        event.preventDefault()
        goPrevious()
      } else if (event.key === 'PageDown' || (event.shiftKey && event.key === 'ArrowRight')) {
        event.preventDefault()
        goNext()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [goNext, goPrevious, onClose, pipActive])

  return (
    <div
      className={`dragon-video-viewer${embedded ? ' is-inline' : ''}${pipActive ? ' pip-active' : ''}${rotated && !nativeOrientation ? ' rotated' : ''}`}
      role={embedded ? undefined : 'dialog'}
      aria-modal={embedded ? undefined : !pipActive}
      aria-hidden={pipActive || undefined}
      aria-label={entry.name}
    >
      {!embedded && (
        <div className="dragon-video-header">
          <span className="dragon-video-title" title={entry.path}>
            {entry.name}
          </span>
          {hasSiblings && (
            <span className="dragon-video-counter">
              {currentIndex + 1} / {videoEntries.length}
            </span>
          )}
          {(!IS_MOBILE_DEVICE || alwaysShowClose) && (
            <button
              type="button"
              className="dragon-video-close"
              aria-label="关闭"
              onClick={() => onClose?.()}
            >
              <X size={20} />
            </button>
          )}
        </div>
      )}
      <div ref={gestureHintRef} className="dragon-video-gesture-hint" aria-hidden="true" />
      {IS_MOBILE_DEVICE && !embedded && (
        <div
          className={`dragon-video-quick-actions${quickActionsVisible ? ' visible' : ''}`}
          aria-hidden={!quickActionsVisible}
        >
          {/* 上一曲/下一曲各自独立居中，始终左右对称。 */}
          <button
            type="button"
            className="dragon-video-quick-btn side left"
            aria-label="上一个视频"
            disabled={!canPrevious}
            onClick={goPrevious}
          >
            <SkipBack size={28} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="dragon-video-quick-btn side right"
            aria-label="下一个视频"
            disabled={!canNext}
            onClick={goNext}
          >
            <SkipForward size={28} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="dragon-video-quick-btn secondary settings"
            aria-label="播放设置"
            onClick={toggleSettings}
          >
            <Settings size={22} strokeWidth={2} />
          </button>
          <div className="dragon-video-quick-tools">
            <button
              type="button"
              className="dragon-video-quick-btn"
              aria-label={playing ? '暂停' : '播放'}
              onClick={togglePlay}
            >
              {playing ? (
                <Pause size={26} strokeWidth={2} />
              ) : (
                <Play size={26} strokeWidth={2} />
              )}
            </button>
            {hasSiblings && (
              <button
                type="button"
                className={`dragon-video-quick-btn secondary${shuffleOn ? ' active' : ''}`}
                aria-label="随机播放"
                aria-pressed={shuffleOn}
                onClick={toggleShuffle}
              >
                <Shuffle size={22} strokeWidth={2} />
              </button>
            )}
            {nativeOrientation && (
              <button
                type="button"
                className={`dragon-video-quick-btn secondary${rotated ? ' active' : ''}`}
                aria-label="横屏/竖屏播放"
                aria-pressed={rotated}
                onClick={toggleRotate}
              >
                <RotateCw size={22} strokeWidth={2} />
              </button>
            )}
            <button
              type="button"
              className={`dragon-video-quick-btn secondary${aspectRatio !== 'default' ? ' active' : ''}`}
              aria-label="切换画面比例"
              title={`画面比例：${aspectRatio === 'default' ? '自适应' : aspectRatio}`}
              onClick={cycleAspectRatio}
            >
              <Proportions size={22} strokeWidth={2} />
            </button>
            {onDelete && (
              <button
                type="button"
                className="dragon-video-quick-btn tiny danger"
                aria-label="删除视频"
                onClick={handleDelete}
              >
                <Trash2 size={18} strokeWidth={2} />
              </button>
            )}
          </div>
          <div className="dragon-video-quick-row">
            <button
              type="button"
              className="dragon-video-quick-btn secondary"
              aria-label="快退 10 秒"
              onClick={() => seekBy(-10)}
            >
              <Rewind size={22} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="dragon-video-quick-btn secondary"
              aria-label="减速"
              onClick={() => changeSpeed(-0.25)}
            >
              <Minus size={22} strokeWidth={2} />
            </button>
            <span className="dragon-video-quick-rate" title="当前倍速">
              {Number(playbackRate.toFixed(2))}×
            </span>
            <button
              type="button"
              className="dragon-video-quick-btn secondary"
              aria-label="加速"
              onClick={() => changeSpeed(0.25)}
            >
              <Plus size={22} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="dragon-video-quick-btn secondary"
              aria-label="快进 10 秒"
              onClick={() => seekBy(10)}
            >
              <FastForward size={22} strokeWidth={2} />
            </button>
          </div>
        </div>
      )}
      <div className="dragon-video-player" ref={containerRef} />
    </div>
  )
}
