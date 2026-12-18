import { useCallback, useEffect, useRef, useState } from 'react'
import { thumbUrl, webdavUrl } from './api/webdav'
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

export function VideoPipApp() {
  const [payload, setPayload] = useState<DragonVideoPipPayload | null>(null)
  const [error, setError] = useState('')
  const channelRef = useRef<BroadcastChannel | null>(null)
  const lastStateRef = useRef<VideoPlayerPlaybackState | null>(null)
  const payloadUpdatedRef = useRef(false)

  useEffect(() => {
    document.body.classList.add('video-pip-window')
    return () => document.body.classList.remove('video-pip-window')
  }, [])

  useEffect(() => {
    const bridge = window.dragonDesktop
    if (!bridge?.getVideoPipPayload) {
      setError('当前客户端版本不支持画中画，请更新客户端')
      return
    }
    let cancelled = false
    void bridge
      .getVideoPipPayload()
      .then((data) => {
        if (cancelled || payloadUpdatedRef.current) return
        if (!data || !data.entry) {
          setError('画中画数据已失效，请关闭窗口重试')
          return
        }
        setPayload(data)
      })
      .catch(() => {
        if (!cancelled && !payloadUpdatedRef.current) setError('读取视频信息失败')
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
      setPayload(next)
    })
    return () => {
      bridge.offVideoPipPayload?.()
    }
  }, [])

  useEffect(() => {
    const postFinal = () => {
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
  }, [])

  const handlePlaybackState = useCallback((state: VideoPlayerPlaybackState) => {
    lastStateRef.current = state
    if (!channelRef.current) {
      try {
        channelRef.current = new BroadcastChannel(PIP_CHANNEL)
      } catch {
        return
      }
    }
    try {
      channelRef.current.postMessage({ type: 'state', state })
    } catch {
      /* ignore */
    }
  }, [])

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
    const state = lastStateRef.current
    if (state && channelRef.current) {
      try {
        channelRef.current.postMessage({ type: 'state', state })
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
  }, [])

  if (error) {
    return (
      <div className="dragon-video-pip-message">
        <span>{error}</span>
        <button type="button" onClick={closeWindow}>
          关闭
        </button>
      </div>
    )
  }

  if (!payload) {
    return <div className="dragon-video-pip-message">正在加载视频…</div>
  }

  const subtitles: VideoPlayerSubtitle[] = payload.subtitles ?? []

  return (
    <VideoPlayer
      key={payload.entry.path}
      entry={payload.entry}
      entries={[payload.entry]}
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
      onClose={closeWindow}
      alwaysShowClose
      allowDownload={false}
    />
  )
}
