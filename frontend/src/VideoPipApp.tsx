import { useCallback, useEffect, useRef, useState } from 'react'
import { thumbUrl, webdavUrl } from './api/webdav'
import i18n from './i18n'
import type { DragonVideoPipPayload } from './types/desktop'
import {
  VideoPlayer,
  type VideoPlayerEntry,
  type VideoPlayerPlaybackState,
  type VideoPlayerSource,
  type VideoPlayerSubtitle,
} from './components/preview/VideoPlayer'

// 桌面客户端画中画浮窗（dragon://ui/?videoPip=1）：
// 在独立置顶小窗里渲染与主站相同的主播放器，控件和进度条与主播放器完全一致；
// 播放状态通过 BroadcastChannel 同步回主窗口，关闭后主窗口恢复并续播。
const PIP_CHANNEL = 'dragon-video-pip'
// 记录上次关闭画中画时的显示模式：'1' 全屏 / '0' 窗口模式。
const PIP_FULLSCREEN_KEY = 'dragon.videoPipFullscreen'

export function VideoPipApp() {
  const [payload, setPayload] = useState<DragonVideoPipPayload | null>(null)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const deletingRef = useRef(false)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const lastStateRef = useRef<VideoPlayerPlaybackState | null>(null)
  const payloadUpdatedRef = useRef(false)
  const lastVideoSizeRef = useRef<{ width: number; height: number } | null>(null)
  const fullscreenRestoreRef = useRef(false)

  const persistPipMode = useCallback(() => {
    try {
      localStorage.setItem(PIP_FULLSCREEN_KEY, document.fullscreenElement ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [])

  const fitWindowToVideo = useCallback(async (width: number, height: number) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    lastVideoSizeRef.current = { width, height }
    const bridge = window.dragonDesktop
    if (!bridge?.fitVideoPipWindow) return
    if (document.fullscreenElement) return
    try {
      await bridge.fitVideoPipWindow(width, height)
    } catch {
      /* ignore */
    }
  }, [])

  const ensureChannel = useCallback(() => {
    if (!channelRef.current) {
      try {
        channelRef.current = new BroadcastChannel(PIP_CHANNEL)
      } catch {
        return null
      }
    }
    return channelRef.current
  }, [])

  useEffect(() => {
    document.body.classList.add('video-pip-window')
    return () => document.body.classList.remove('video-pip-window')
  }, [])

  useEffect(() => {
    const bridge = window.dragonDesktop
    if (!bridge?.getVideoPipPayload) {
      setError(i18n.t('当前客户端版本不支持画中画，请更新客户端'))
      return
    }
    let cancelled = false
    void bridge
      .getVideoPipPayload()
      .then((data) => {
        if (cancelled || payloadUpdatedRef.current) return
        if (!data || !data.entry) {
          setError(i18n.t('画中画数据已失效，请关闭窗口重试'))
          return
        }
        setPayload(data)
      })
      .catch(() => {
        if (!cancelled && !payloadUpdatedRef.current) setError(i18n.t('读取视频信息失败'))
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 主窗口在画中画播放期间切换了其他文件：主进程把新载荷推送到浮窗。
  useEffect(() => {
    const bridge = window.dragonDesktop
    if (!bridge?.onVideoPipPayload) return
    bridge.onVideoPipPayload((next) => {
      if (!next || !next.entry) return
      payloadUpdatedRef.current = true
      lastStateRef.current = null
      setError('')
      if (!deletingRef.current) {
        setConfirmDelete(false)
        setDeleteError('')
      }
      setPayload(next)
    })
    return () => {
      bridge.offVideoPipPayload?.()
    }
  }, [])

  useEffect(() => {
    const postFinal = () => {
      persistPipMode()
      const state = lastStateRef.current
      if (!state || !channelRef.current) return
      try {
        channelRef.current.postMessage({ type: 'state', state })
      } catch {
        /* ignore */
      }
    }
    window.addEventListener('beforeunload', postFinal)
    window.addEventListener('pagehide', postFinal)
    return () => {
      window.removeEventListener('beforeunload', postFinal)
      window.removeEventListener('pagehide', postFinal)
      try {
        channelRef.current?.close()
      } catch {
        /* ignore */
      }
      channelRef.current = null
    }
  }, [persistPipMode])

  // 记录全屏/窗口模式变化；退出全屏后按当前视频比例重新适配窗口尺寸。
  useEffect(() => {
    let refitTimer = 0
    const onFullscreenChange = () => {
      persistPipMode()
      if (document.fullscreenElement) {
        window.clearTimeout(refitTimer)
        return
      }
      const size = lastVideoSizeRef.current
      if (!size) return
      // 等系统窗口退出全屏并恢复原尺寸后再调整，避免主进程仍处于全屏状态时被跳过。
      window.clearTimeout(refitTimer)
      refitTimer = window.setTimeout(() => {
        void fitWindowToVideo(size.width, size.height)
      }, 200)
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => {
      window.clearTimeout(refitTimer)
      document.removeEventListener('fullscreenchange', onFullscreenChange)
    }
  }, [fitWindowToVideo, persistPipMode])

  // 恢复上次关闭时的播放模式：上次窗口模式关闭则继续窗口模式，上次全屏则恢复全屏。
  // 等播放器首个视频加载完成（控件已挂载）后再触发，保证通过播放器全屏按钮进入全屏。
  const restorePipFullscreenIfNeeded = useCallback(() => {
    if (fullscreenRestoreRef.current) return
    fullscreenRestoreRef.current = true
    let remembered = ''
    try {
      remembered = localStorage.getItem(PIP_FULLSCREEN_KEY) || ''
    } catch {
      remembered = ''
    }
    if (remembered !== '1' || document.fullscreenElement) return
    const bridge = window.dragonDesktop
    if (bridge?.setVideoPipFullscreen) {
      void bridge.setVideoPipFullscreen(true)
    }
  }, [])

  const handlePlaybackState = useCallback(
    (state: VideoPlayerPlaybackState) => {
      lastStateRef.current = state
      const channel = ensureChannel()
      if (!channel) return
      try {
        channel.postMessage({ type: 'state', state })
      } catch {
        /* ignore */
      }
    },
    [ensureChannel],
  )

  const resolveSource = useCallback(
    async (target: VideoPlayerEntry): Promise<VideoPlayerSource> => ({
      url: webdavUrl(target.path),
      revoke: () => {},
    }),
    [],
  )

  const resolvePoster = useCallback(
    (target: VideoPlayerEntry) =>
      thumbUrl(target.path, 512, target.modified || String(target.size ?? 0)),
    [],
  )

  const closeWindow = useCallback(() => {
    persistPipMode()
    const state = lastStateRef.current
    const channel = ensureChannel()
    if (state && channel) {
      try {
        channel.postMessage({ type: 'state', state })
      } catch {
        /* ignore */
      }
    }
    const bridge = window.dragonDesktop
    if (bridge?.closeVideoPip) {
      void bridge.closeVideoPip()
    } else {
      window.close()
    }
  }, [ensureChannel, persistPipMode])

  // 浮窗内切换上一曲/下一曲：通知主窗口选中对应视频，由主窗口推送新的载荷。
  const requestSelect = useCallback(
    (path: string) => {
      const channel = ensureChannel()
      if (!channel || !path) return
      try {
        channel.postMessage({ type: 'select', path })
      } catch {
        /* ignore */
      }
    },
    [ensureChannel],
  )

  // 浮窗内点「退出画中画」：把最新进度发回主窗口后关闭浮窗，主窗口继续全屏播放。
  const exitToMain = useCallback(() => {
    try {
      document.querySelector('video')?.pause()
    } catch {
      /* ignore */
    }
    const state = lastStateRef.current
    const channel = ensureChannel()
    if (channel) {
      try {
        channel.postMessage({ type: 'state', state })
        channel.postMessage({ type: 'exit-to-main', state })
      } catch {
        /* ignore */
      }
    }
    // 等主窗口收到 BroadcastChannel 消息并切回主播放器，再真正关闭浮窗。
    window.setTimeout(() => {
      const bridge = window.dragonDesktop
      if (bridge?.closeVideoPip) {
        void bridge.closeVideoPip()
      } else {
        window.close()
      }
    }, 80)
  }, [ensureChannel])

  const requestMainDelete = useCallback(
    (requestId: string, path: string) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const channel = ensureChannel()
        if (!channel) {
          resolve({ ok: false, error: i18n.t('当前客户端不支持删除') })
          return
        }
        let settled = false
        let timer = 0
        function onMessage(event: MessageEvent) {
          const message = event.data
          if (
            !message ||
            message.type !== 'pip-delete-result' ||
            message.requestId !== requestId
          ) {
            return
          }
          if (settled) return
          settled = true
          cleanup()
          resolve({
            ok: Boolean(message.ok),
            error: typeof message.error === 'string' ? message.error : undefined,
          })
        }
        const cleanup = () => {
          window.clearTimeout(timer)
          channel.removeEventListener('message', onMessage)
        }
        channel.addEventListener('message', onMessage)
        timer = window.setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          resolve({ ok: false, error: i18n.t('主窗口未响应，删除超时') })
        }, 15000)
        try {
          channel.postMessage({ type: 'pip-delete', requestId, path })
        } catch {
          if (!settled) {
            settled = true
            cleanup()
            resolve({ ok: false, error: i18n.t('发送删除请求失败') })
          }
        }
      }),
    [ensureChannel],
  )

  const handleDeleteRequest = useCallback(() => {
    if (deletingRef.current) return
    setDeleteError('')
    setConfirmDelete(true)
  }, [])

  const dismissDeleteConfirm = useCallback(() => {
    if (deletingRef.current) return
    setConfirmDelete(false)
    setDeleteError('')
  }, [])

  const confirmDeleteVideo = useCallback(async () => {
    const current = payload
    if (!current || deletingRef.current) return
    deletingRef.current = true
    setDeleting(true)
    setDeleteError('')
    const video = document.querySelector('video')
    const stateBefore = lastStateRef.current
    const resumeTime = stateBefore?.currentTime ?? current.currentTime ?? 0
    const wasPaused = stateBefore ? stateBefore.paused || stateBefore.ended : current.paused
    const sourceUrl = webdavUrl(current.entry.path)
    // 先释放画中画播放器持有的文件/流句柄，否则 Windows 上无法删除正在播放的文件。
    if (video) {
      try {
        video.pause()
      } catch {
        /* ignore */
      }
      try {
        video.removeAttribute('src')
        video.load()
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 350))
    const requestId = `del-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const result = await requestMainDelete(requestId, current.entry.path)
    if (result.ok) {
      deletingRef.current = false
      setDeleting(false)
      setConfirmDelete(false)
      closeWindow()
      return
    }
    // 删除失败：恢复画中画播放。
    if (video) {
      try {
        video.src = sourceUrl
        video.load()
        video.addEventListener(
          'loadedmetadata',
          () => {
            try {
              if (Number.isFinite(resumeTime) && resumeTime > 0) {
                video.currentTime = resumeTime
              }
            } catch {
              /* ignore */
            }
            if (!wasPaused) void video.play().catch(() => {})
          },
          { once: true },
        )
      } catch {
        /* ignore */
      }
    }
    deletingRef.current = false
    setDeleting(false)
    setDeleteError(result.error || i18n.t('删除失败'))
  }, [payload, requestMainDelete, closeWindow])

  if (error) {
    return (
      <div className="dragon-video-pip-message">
        <span>{error}</span>
        <button type="button" onClick={closeWindow}>
          {i18n.t('关闭')}
        </button>
      </div>
    )
  }

  if (!payload) {
    return <div className="dragon-video-pip-message">{i18n.t('正在加载视频…')}</div>
  }

  const subtitles: VideoPlayerSubtitle[] = payload.subtitles ?? []
  const pipEntries = payload.entries?.length ? payload.entries : [payload.entry]

  return (
    <>
      <VideoPlayer
        entry={payload.entry}
        entries={pipEntries}
        onSelect={(target) => requestSelect(target.path)}
        resolveSource={resolveSource}
        resolvePoster={resolvePoster}
        subtitles={subtitles}
        initialState={{
          currentTime: payload.currentTime,
          paused: payload.paused,
          playbackRate: payload.playbackRate,
          volume: payload.volume,
          muted: payload.muted,
        }}
        onPlaybackState={handlePlaybackState}
        onVideoDimensions={(width, height) => {
          void fitWindowToVideo(width, height)
          restorePipFullscreenIfNeeded()
        }}
        onDelete={handleDeleteRequest}
        onClose={closeWindow}
        onExitPip={exitToMain}
        alwaysShowClose
        allowDownload={false}
      />
      {confirmDelete && (
        <div
          className="dragon-video-pip-confirm"
          role="dialog"
          aria-modal="true"
          aria-label={i18n.t('确认删除视频')}
        >
          <div className="dragon-video-pip-confirm-card">
            <div className="dragon-video-pip-confirm-title">
              {i18n.t('删除「{{name}}」？', { name: payload.entry.name })}
            </div>
            <div className="dragon-video-pip-confirm-text">
              {i18n.t('视频文件将被永久删除，且不可恢复。')}
            </div>
            {deleteError && <div className="dragon-video-pip-confirm-error">{deleteError}</div>}
            <div className="dragon-video-pip-confirm-actions">
              <button
                type="button"
                className="dragon-video-pip-confirm-btn"
                onClick={dismissDeleteConfirm}
                disabled={deleting}
              >
                {i18n.t('取消')}
              </button>
              <button
                type="button"
                className="dragon-video-pip-confirm-btn danger"
                onClick={() => void confirmDeleteVideo()}
                disabled={deleting}
              >
                {deleting ? i18n.t('正在删除…') : i18n.t('删除')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
