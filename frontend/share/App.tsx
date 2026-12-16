import { useEffect, useMemo, useState } from 'react'
import {
  Download,
  Eye,
  File as FileIcon,
  FileAudio,
  Play,
} from 'lucide-react'
import {
  api,
  fileUrl,
  formatBytes,
  formatExpiry,
  isDocumentKind,
  previewLabel,
  tokenFromLocation,
  type ShareEntry,
  type ShareInfo,
} from './api'
import { EntryIcon, Loading } from './ui'
import { DirectoryPage } from './DirectoryPage'
import { TheaterPage } from './TheaterPage'
import { DocumentPreviewBody, ShareVideoPlayer } from './Preview'
import { ShareAudioPlayer } from './AudioPlayer'
import { ImageLightbox, type ImageLightboxSlide } from '../src/components/preview/ImageLightbox'
import { useOverlayBack } from './useOverlayBack'

function SingleFilePage({ info }: { info: ShareInfo }) {
  const file = info.file!
  const canPlayVideo = info.permissions.preview && file.preview_kind === 'video'
  const [playing, setPlaying] = useState(canPlayVideo)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const playerSourceEntry: ShareEntry = {
    name: file.name,
    path: '',
    is_dir: false,
    size: file.size,
    mtime: file.mtime,
    preview_kind: file.preview_kind,
  }

  useOverlayBack(playing && canPlayVideo, () => setPlaying(false))
  useOverlayBack(lightboxOpen, () => setLightboxOpen(false))

  const slides = useMemo<ImageLightboxSlide[]>(
    () => [
      {
        key: file.name,
        src: fileUrl(info, '', 'preview'),
        alt: file.name,
        title: file.name,
        thumbnail: `/api/share/${encodeURIComponent(info.id)}/thumb?${new URLSearchParams({
          path: '',
          size: '256',
        }).toString()}`,
        ...(info.permissions.download
          ? { download: { url: fileUrl(info, '', 'download'), filename: file.name } }
          : {}),
      },
    ],
    [file.name, info],
  )

  const renderPreview = () => {
    if (!info.permissions.preview) {
      return (
        <div className="empty-preview">
          <Eye size={36} />
          <p>分享者没有开放预览{info.permissions.download ? '，请下载后查看。' : '。'}</p>
        </div>
      )
    }
    if (file.preview_kind === 'video') {
      return (
        <div className="empty-preview">
          <button className="btn btn-primary" onClick={() => setPlaying(true)}>
            <Play size={18} /> 播放视频
          </button>
        </div>
      )
    }
    if (file.preview_kind === 'audio') {
      return (
        <div className="single-audio-wrap">
          <ShareAudioPlayer
            info={info}
            entry={playerSourceEntry}
            playlist={[playerSourceEntry]}
            onSelect={() => {}}
            resumeKeyPrefix={`dragon.share.${info.id}`}
          />
        </div>
      )
    }
    if (file.preview_kind === 'image') {
      return (
        <button
          type="button"
          className="single-image-button"
          onClick={() => setLightboxOpen(true)}
          title="点击查看大图"
        >
          <img
            className="preview-image"
            src={fileUrl(info, '', 'preview')}
            alt={file.name}
          />
        </button>
      )
    }
    if (isDocumentKind(file.preview_kind)) {
      return (
        <div className="dragon-doc-body single-doc-body">
          <DocumentPreviewBody info={info} entry={playerSourceEntry} />
        </div>
      )
    }
    return (
      <div className="empty-preview">
        <FileIcon size={40} />
        <p>这种文件不支持在线预览{info.permissions.download ? '，可以下载后打开。' : '。'}</p>
      </div>
    )
  }

  return (
    <>
      {canPlayVideo && playing && (
        <ShareVideoPlayer
          info={info}
          entry={playerSourceEntry}
          onClose={() => setPlaying(false)}
          alwaysShowClose
          resumeKeyPrefix={`dragon.share.${info.id}`}
        />
      )}
      {lightboxOpen && (
        <ImageLightbox
          slides={slides}
          index={0}
          allowDownload={info.permissions.download}
          onClose={() => setLightboxOpen(false)}
        />
      )}
      <main className="single-page">
        <section className="single-card">
          <header className="file-head">
            <div className="file-heading">
              <div className="file-icon">
                <EntryIcon
                  entry={{
                    name: file.name,
                    path: '',
                    is_dir: false,
                    size: file.size,
                    mtime: file.mtime,
                    preview_kind: file.preview_kind,
                  }}
                />
              </div>
              <div className="file-meta">
                <h1>{file.name}</h1>
                <div className="muted">
                  {previewLabel(file.preview_kind)} · {formatBytes(file.size)} ·{' '}
                  {formatExpiry(info.expires_at)}
                </div>
              </div>
            </div>
            {info.permissions.download && (
              <a className="btn btn-primary" href={fileUrl(info, '', 'download')}>
                <Download size={18} /> 下载文件
              </a>
            )}
          </header>
          <div className="single-preview">{renderPreview()}</div>
        </section>
      </main>
    </>
  )
}

type PageState =
  | { phase: 'loading' }
  | { phase: 'ready'; info: ShareInfo }
  | { phase: 'expired' }
  | { phase: 'invalid' }
  | { phase: 'message'; message: string }

export function App() {
  const [state, setState] = useState<PageState>({ phase: 'loading' })
  const [retry, setRetry] = useState(0)
  const token = useMemo(() => tokenFromLocation(), [])

  useEffect(() => {
    if (!token) {
      setState({ phase: 'invalid' })
      return
    }
    let cancelled = false
    setState({ phase: 'loading' })
    api<ShareInfo>('/api/share/session', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then((info) => {
        if (cancelled) return
        document.title = info.title || '文件分享'
        setState({ phase: 'ready', info })
      })
      .catch((reason) => {
        if (cancelled) return
        if (reason instanceof Error && 'status' in reason) {
          const failure = reason as { code?: string; status?: number; message?: string }
          if (failure.code === 'expired' || failure.status === 410) {
            setState({ phase: 'expired' })
            return
          }
          if (failure.code === 'invalid' || failure.status === 404) {
            setState({ phase: 'invalid' })
            return
          }
          setState({ phase: 'message', message: failure.message || '请求失败' })
          return
        }
        setState({ phase: 'message', message: '无法打开分享，请稍后重试' })
      })
    return () => {
      cancelled = true
    }
  }, [token, retry])

  if (state.phase === 'loading') {
    return (
      <div className="page-center">
        <Loading label="正在打开分享…" />
      </div>
    )
  }

  if (state.phase === 'expired' || state.phase === 'invalid' || state.phase === 'message') {
    const title =
      state.phase === 'expired'
        ? '分享已过期'
        : state.phase === 'invalid'
          ? '链接无效或已失效'
          : '暂时无法打开'
    const text =
      state.phase === 'expired'
        ? '这个分享已经超过有效期。如果还需要访问，请联系分享者重新分享。'
        : state.phase === 'invalid'
          ? '这个链接可能已被停用、重置，或者分享的内容已经不存在。'
          : state.message
    return (
      <div className="page-center">
        <div className="notice-card">
          <div className="notice-icon">
            <FileIcon size={30} />
          </div>
          <h1>{title}</h1>
          <p>{text}</p>
          {state.phase === 'message' && (
            <button className="btn btn-primary" onClick={() => setRetry((value) => value + 1)}>
              重试
            </button>
          )}
        </div>
      </div>
    )
  }

  const { info } = state
  const fatal = (kind: 'expired' | 'invalid') => setState({ phase: kind })

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>文件分享</span>
        </div>
        <div className="topbar-note">{formatExpiry(info.expires_at)}</div>
      </header>
      {info.kind === 'file' && info.file ? (
        <SingleFilePage info={info} />
      ) : info.view_mode === 'theater' ? (
        <TheaterPage info={info} onFatal={fatal} />
      ) : (
        <DirectoryPage info={info} onFatal={fatal} />
      )}
    </div>
  )
}
