import { lazy, Suspense, useCallback, useEffect, useMemo } from 'react'
import { Download, Eye, File as FileIcon, X } from 'lucide-react'
import {
  VideoPlayer,
  type VideoPlayerEntry,
  type VideoPlayerSubtitle,
} from '../src/components/preview/VideoPlayer'
import {
  fileUrl,
  fetchShareBytes,
  formatBytes,
  formatDate,
  isDocumentKind,
  previewLabel,
  resolveShareRelative,
  type ShareEntry,
  type ShareInfo,
  type ShareSubtitle,
} from './api'
import { EntryIcon, Loading } from './ui'
import { ShareAudioPlayer } from './AudioPlayer'

const PdfViewer = lazy(() =>
  import('../src/components/preview/PdfPreview').then((module) => ({ default: module.PdfViewer })),
)
const TextViewer = lazy(() =>
  import('../src/components/preview/TextPreview').then((module) => ({ default: module.TextViewer })),
)
const DocxViewer = lazy(() =>
  import('../src/components/preview/DocxPreview').then((module) => ({ default: module.DocxViewer })),
)
const XlsxViewer = lazy(() =>
  import('../src/components/preview/XlsxPreview').then((module) => ({ default: module.XlsxViewer })),
)

function toPlayerEntry(entry: ShareEntry): VideoPlayerEntry {
  return {
    name: entry.name,
    path: entry.path,
    size: entry.size,
    modified: String(entry.mtime),
  }
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

function fallbackSubtitles(entry: ShareEntry, entries: ShareEntry[]): ShareSubtitle[] {
  if (entry.preview_kind !== 'video') return []
  const stemIndex = entry.name.lastIndexOf('.')
  const stem = stemIndex > 0 ? entry.name.slice(0, stemIndex) : entry.name
  const found: ShareSubtitle[] = []
  for (const item of entries) {
    if (item.is_dir) continue
    const ext = extensionOf(item.name)
    if (ext !== 'vtt' && ext !== 'srt' && ext !== 'ass') continue
    if (item.name !== `${stem}.${ext}` && !item.name.startsWith(`${stem}.`)) continue
    let label = item.name.slice(stem.length + 1)
    if (label.toLowerCase().endsWith(`.${ext}`)) {
      label = label.slice(0, -(ext.length + 1)).replace(/\.$/, '')
    }
    found.push({
      name: item.name,
      path: item.path,
      type: ext,
      label: label || '字幕',
    })
  }
  found.sort((a, b) => {
    if ((a.label === '字幕') !== (b.label === '字幕')) return a.label === '字幕' ? -1 : 1
    return a.label.localeCompare(b.label, 'zh-CN')
  })
  return found
}

/** 当前视频自动发现同目录同名中文字幕（.vtt / .srt / .ass）。 */
export function resolveSubtitles(
  info: ShareInfo,
  entry: ShareEntry,
  entries: ShareEntry[],
): VideoPlayerSubtitle[] {
  const list = entry.subtitles?.length ? entry.subtitles : fallbackSubtitles(entry, entries)
  return list.map((item) => ({
    url: fileUrl(info, item.path, 'preview'),
    type: item.type,
    label: item.label || '字幕',
  }))
}

export function ShareVideoPlayer({
  info,
  entry,
  playlist,
  subtitles,
  onSelect,
  onClose,
  embedded = false,
  alwaysShowClose = false,
  resumeKeyPrefix,
}: {
  info: ShareInfo
  entry: ShareEntry
  playlist?: ShareEntry[]
  subtitles?: VideoPlayerSubtitle[]
  onSelect?: (entry: ShareEntry) => void
  onClose?: () => void
  embedded?: boolean
  alwaysShowClose?: boolean
  resumeKeyPrefix?: string
}) {
  const playerEntries = useMemo(() => {
    const list = playlist && playlist.length ? [...playlist] : []
    if (!list.some((item) => item.path === entry.path)) list.unshift(entry)
    return list.map(toPlayerEntry)
  }, [playlist, entry])

  const resolveSource = useCallback(
    (target: VideoPlayerEntry) =>
      Promise.resolve({
        url: fileUrl(info, target.path, 'preview'),
        revoke: () => {},
      }),
    [info],
  )

  const resolvePoster = useCallback(
    (target: VideoPlayerEntry) =>
      info.permissions.preview
        ? `/api/share/${encodeURIComponent(info.id)}/thumb?${new URLSearchParams({
            path: target.path,
            size: '512',
          }).toString()}`
        : undefined,
    [info],
  )

  const handleSelect = useCallback(
    (target: VideoPlayerEntry) => {
      const original = playlist?.find((item) => item.path === target.path)
      if (original && onSelect) onSelect(original)
    },
    [playlist, onSelect],
  )

  return (
    <VideoPlayer
      entry={toPlayerEntry(entry)}
      entries={playerEntries}
      resolveSource={resolveSource}
      resolvePoster={resolvePoster}
      subtitles={subtitles}
      onSelect={onSelect ? handleSelect : undefined}
      onClose={onClose}
      alwaysShowClose={alwaysShowClose}
      allowDownload={info.permissions.download}
      embedded={embedded}
      resumeKeyPrefix={resumeKeyPrefix ?? `dragon.share.${info.id}`}
    />
  )
}

/** 复用主站 PDF / 文本 / Word / Excel 预览组件的正文部分。 */
export function DocumentPreviewBody({
  info,
  entry,
}: {
  info: ShareInfo
  entry: ShareEntry
}) {
  const kind = entry.preview_kind
  const loadBytes = useCallback(() => fetchShareBytes(info, entry.path), [info, entry.path])
  const resolveLink = useCallback(
    (relative: string) => {
      const resolved = resolveShareRelative(entry.path, relative)
      if (!resolved) return null
      return fileUrl(info, resolved, 'preview')
    },
    [info, entry.path],
  )
  const sourceKey = `${entry.path}|${entry.mtime}|${entry.size}`

  return (
    <Suspense fallback={<Loading label="正在加载预览组件…" />}>
      {kind === 'pdf' ? (
        <PdfViewer cacheKey={sourceKey} url={fileUrl(info, entry.path, 'preview')} />
      ) : kind === 'docx' ? (
        <DocxViewer sourceKey={sourceKey} loadBytes={loadBytes} />
      ) : kind === 'xlsx' ? (
        <XlsxViewer sourceKey={sourceKey} loadBytes={loadBytes} />
      ) : (
        <TextViewer
          name={entry.name}
          sourceKey={sourceKey}
          kind={kind}
          loadBytes={loadBytes}
          resolveLink={resolveLink}
        />
      )}
    </Suspense>
  )
}

export function ShareDocumentModal({
  info,
  entry,
  onClose,
}: {
  info: ShareInfo
  entry: ShareEntry
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="dragon-doc-viewer" role="dialog" aria-modal="true" aria-label={entry.name}>
      <div className="dragon-doc-header">
        <span className="dragon-doc-title" title={entry.path}>
          {entry.name}
        </span>
        <div className="dragon-doc-actions">
          {info.permissions.download && (
            <a className="btn btn-primary btn-small" href={fileUrl(info, entry.path, 'download')}>
              <Download size={15} /> 下载
            </a>
          )}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭预览">
            <X size={20} />
          </button>
        </div>
      </div>
      <div className="dragon-doc-body">
        <DocumentPreviewBody info={info} entry={entry} />
      </div>
    </div>
  )
}

export function SharePreviewModal({
  info,
  entry,
  entries,
  playlist,
  onSelectEntry,
  onClose,
}: {
  info: ShareInfo
  entry: ShareEntry
  entries: ShareEntry[]
  playlist?: ShareEntry[]
  onSelectEntry: (entry: ShareEntry) => void
  onClose: () => void
}) {
  const subtitles = useMemo(
    () => resolveSubtitles(info, entry, entries),
    [info, entry, entries],
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (entry.preview_kind === 'video' && info.permissions.preview) {
    return (
      <ShareVideoPlayer
        info={info}
        entry={entry}
        playlist={playlist}
        subtitles={subtitles}
        onSelect={onSelectEntry}
        onClose={onClose}
        alwaysShowClose
        resumeKeyPrefix={`dragon.share.${info.id}`}
      />
    )
  }

  if (entry.preview_kind === 'audio' && info.permissions.preview) {
    return (
      <div
        className="modal-backdrop audio-backdrop"
        onMouseDown={(event) => event.target === event.currentTarget && onClose()}
      >
        <div className="modal-card audio-modal" role="dialog" aria-modal="true" aria-label={entry.name}>
          <header className="modal-head">
            <div className="modal-title">
              <EntryIcon entry={entry} small />
              <span title={entry.name}>{entry.name}</span>
              <span className="muted small">{formatBytes(entry.size)}</span>
            </div>
            <div className="modal-actions">
              {info.permissions.download && (
                <a className="btn btn-primary btn-small" href={fileUrl(info, entry.path, 'download')}>
                  <Download size={15} /> 下载
                </a>
              )}
              <button className="icon-btn" onClick={onClose} aria-label="关闭预览">
                <X size={20} />
              </button>
            </div>
          </header>
          <div className="modal-body audio-modal-body">
            <ShareAudioPlayer
              info={info}
              entry={entry}
              playlist={playlist && playlist.length ? playlist : [entry]}
              onSelect={onSelectEntry}
              resumeKeyPrefix={`dragon.share.${info.id}`}
            />
          </div>
        </div>
      </div>
    )
  }

  if (isDocumentKind(entry.preview_kind) && info.permissions.preview) {
    return <ShareDocumentModal info={info} entry={entry} onClose={onClose} />
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={entry.name}>
        <header className="modal-head">
          <div className="modal-title">
            <EntryIcon entry={entry} small />
            <span title={entry.name}>{entry.name}</span>
            <span className="muted small">{formatBytes(entry.size)}</span>
          </div>
          <div className="modal-actions">
            {info.permissions.download && (
              <a className="btn btn-primary btn-small" href={fileUrl(info, entry.path, 'download')}>
                <Download size={15} /> 下载
              </a>
            )}
            <button className="icon-btn" onClick={onClose} aria-label="关闭预览">
              <X size={20} />
            </button>
          </div>
        </header>
        <div className="modal-body">
          <div className="empty-preview">
            {info.permissions.preview ? <FileIcon size={40} /> : <Eye size={36} />}
            <p>
              {info.permissions.preview
                ? `暂不支持在线预览${previewLabel(entry.preview_kind)}文件${
                    info.permissions.download ? '，可以下载后打开。' : '。'
                  }`
                : `分享者没有开放预览${info.permissions.download ? '，请下载后查看。' : '。'}`}
            </p>
            {entry.mtime > 0 && (
              <span className="muted small">修改时间：{formatDate(entry.mtime)}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
