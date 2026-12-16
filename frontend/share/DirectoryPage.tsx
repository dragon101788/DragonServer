import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUpDown,
  Check,
  Download,
  Eye,
  Folder,
  FolderOpen,
  Images,
  LayoutGrid,
  LoaderCircle,
  Search,
  X,
} from 'lucide-react'
import { ImageLightbox, type ImageLightboxSlide } from '../src/components/preview/ImageLightbox'
import {
  api,
  failureMessage,
  fileUrl,
  formatBytes,
  formatExpiry,
  sortEntries,
  thumbUrl,
  type ShareEntry,
  type ShareInfo,
  type SortDir,
  type SortField,
} from './api'
import { EntryIcon, Loading, ShareThumb } from './ui'
import { SharePreviewModal } from './Preview'
import { useOverlayBack } from './useOverlayBack'

function formatDayLabel(date: Date): string {
  const now = new Date()
  const startOf = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const diff = Math.round((startOf(now) - startOf(date)) / 86400000)
  if (diff === 0) return '今天'
  if (diff === 1) return '昨天'
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

interface PhotoGroup {
  key: string
  label: string
  entries: ShareEntry[]
}

export function DirectoryPage({
  info,
  onFatal,
}: {
  info: ShareInfo
  onFatal: (kind: 'expired' | 'invalid') => void
}) {
  const viewMode: 'photos' | 'grid' | 'list' =
    info.view_mode === 'photos' || info.view_mode === 'grid' ? info.view_mode : 'list'
  const [path, setPath] = useState(() => new URLSearchParams(window.location.search).get('dir') || '')
  const [entries, setEntries] = useState<ShareEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [truncated, setTruncated] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<ShareEntry | null>(null)
  const [lightboxPath, setLightboxPath] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [sortField, setSortField] = useState<SortField>(() =>
    viewMode === 'photos' ? 'mtime' : 'name',
  )
  const [sortDir, setSortDir] = useState<SortDir>(() => (viewMode === 'photos' ? 'desc' : 'asc'))
  const [bundleBusy, setBundleBusy] = useState(false)
  const [bundleError, setBundleError] = useState('')
  const [bundleNotice, setBundleNotice] = useState('')
  const [bundleDone, setBundleDone] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const seq = useRef(0)
  const bundleAbortRef = useRef<AbortController | null>(null)

  const handleFailure = useCallback(
    (reason: unknown): string => failureMessage(reason, onFatal),
    [onFatal],
  )

  const navigate = useCallback((next: string, push = true) => {
    const params = new URLSearchParams(window.location.search)
    if (next) params.set('dir', next)
    else params.delete('dir')
    const query = params.toString()
    const url = `${window.location.pathname}${query ? `?${query}` : ''}`
    if (push) window.history.pushState({ dir: next }, '', url)
    setPath(next)
  }, [])

  useEffect(() => {
    const onPop = () => {
      setPath(new URLSearchParams(window.location.search).get('dir') || '')
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    return () => bundleAbortRef.current?.abort()
  }, [])

  useEffect(() => {
    const current = ++seq.current
    setLoading(true)
    setError('')
    setBundleError('')
    setBundleNotice('')
    setBundleDone(false)
    setSelected(new Set())
    setSearch('')
    const params = new URLSearchParams({ path })
    api<{ entries: ShareEntry[]; truncated: boolean }>(
      `/api/share/${encodeURIComponent(info.id)}/list?${params.toString()}`,
    )
      .then((data) => {
        if (current !== seq.current) return
        setEntries(data.entries || [])
        setTruncated(Boolean(data.truncated))
      })
      .catch((reason) => {
        if (current !== seq.current) return
        setEntries([])
        setError(handleFailure(reason))
      })
      .finally(() => {
        if (current === seq.current) setLoading(false)
      })
  }, [path, info.id, handleFailure, reloadKey])

  const filteredEntries = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const base = keyword
      ? entries.filter((entry) => entry.name.toLowerCase().includes(keyword))
      : entries
    return sortEntries(base, sortField, sortDir)
  }, [entries, search, sortField, sortDir])

  const photoGroups = useMemo<PhotoGroup[] | null>(() => {
    if (viewMode !== 'photos' || sortField !== 'mtime') return null
    const groups = new Map<string, PhotoGroup>()
    for (const entry of filteredEntries) {
      let key: string
      let label: string
      if (entry.is_dir) {
        key = '__dirs'
        label = '文件夹'
      } else {
        const date = new Date(entry.mtime * 1000)
        key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
        label = formatDayLabel(date)
      }
      let group = groups.get(key)
      if (!group) {
        group = { key, label, entries: [] }
        groups.set(key, group)
      }
      group.entries.push(entry)
    }
    return Array.from(groups.values())
  }, [viewMode, sortField, filteredEntries])

  const videoEntries = useMemo(
    () => filteredEntries.filter((entry) => !entry.is_dir && entry.preview_kind === 'video'),
    [filteredEntries],
  )
  const audioEntries = useMemo(
    () => filteredEntries.filter((entry) => !entry.is_dir && entry.preview_kind === 'audio'),
    [filteredEntries],
  )
  const imageEntries = useMemo(
    () => filteredEntries.filter((entry) => !entry.is_dir && entry.preview_kind === 'image'),
    [filteredEntries],
  )

  const lightboxSlides = useMemo<ImageLightboxSlide[]>(
    () =>
      imageEntries.map((entry) => ({
        key: entry.path,
        src: fileUrl(info, entry.path, 'preview'),
        alt: entry.name,
        title: entry.name,
        thumbnail: thumbUrl(info, entry, 256),
        ...(info.permissions.download
          ? { download: { url: fileUrl(info, entry.path, 'download'), filename: entry.name } }
          : {}),
      })),
    [imageEntries, info],
  )
  const lightboxIndex = Math.max(
    0,
    imageEntries.findIndex((entry) => entry.path === lightboxPath),
  )

  const closeOverlay = useCallback(() => {
    setPreview(null)
    setLightboxPath(null)
  }, [])
  const overlayOpen = Boolean(preview || lightboxPath)
  useOverlayBack(overlayOpen, closeOverlay)

  const parts = path ? path.split('/') : []

  const toggle = (entryPath: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(entryPath)) next.delete(entryPath)
      else next.add(entryPath)
      return next
    })
  }

  const allSelected =
    filteredEntries.length > 0 && filteredEntries.every((entry) => selected.has(entry.path))

  const toggleAll = () => {
    setSelected((current) => {
      const next = new Set(current)
      if (allSelected) {
        for (const entry of filteredEntries) next.delete(entry.path)
      } else {
        for (const entry of filteredEntries) next.add(entry.path)
      }
      return next
    })
  }

  const openEntry = (entry: ShareEntry) => {
    if (entry.is_dir) {
      setPreview(null)
      setLightboxPath(null)
      navigate(entry.path)
      return
    }
    if (info.permissions.preview) {
      if (entry.preview_kind === 'image') {
        setLightboxPath(entry.path)
        return
      }
      if (entry.preview_kind) {
        setPreview(entry)
        return
      }
    }
    if (info.permissions.download) {
      window.location.href = fileUrl(info, entry.path, 'download')
    }
  }

  const openPreviewButton = (entry: ShareEntry) => {
    if (entry.preview_kind === 'image') setLightboxPath(entry.path)
    else setPreview(entry)
  }

  const cancelBundle = () => {
    bundleAbortRef.current?.abort()
  }

  const downloadSelected = async () => {
    if (selected.size === 0 || bundleBusy) return
    setBundleBusy(true)
    setBundleError('')
    setBundleDone(false)
    setBundleNotice('正在准备压缩包…')
    const controller = new AbortController()
    bundleAbortRef.current = controller
    try {
      const data = await api<{ url: string }>(
        `/api/share/${encodeURIComponent(info.id)}/bundle`,
        {
          method: 'POST',
          body: JSON.stringify({ paths: Array.from(selected) }),
          signal: controller.signal,
        },
      )
      const anchor = document.createElement('a')
      anchor.href = data.url
      anchor.rel = 'noopener'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setBundleBusy(false)
      setBundleDone(true)
      setBundleNotice('压缩包已开始下载；如果没有弹出保存框，可以点击重试。')
    } catch (reason) {
      if (controller.signal.aborted) {
        setBundleBusy(false)
        setBundleNotice('已取消准备压缩包')
        setBundleDone(false)
        return
      }
      setBundleBusy(false)
      setBundleNotice('')
      setBundleError(handleFailure(reason))
    } finally {
      if (bundleAbortRef.current === controller) bundleAbortRef.current = null
    }
  }

  const renderEntryActions = (entry: ShareEntry, compact = false) => (
    <div className={compact ? 'tile-actions' : 'entry-actions'}>
      {!entry.is_dir && info.permissions.preview && entry.preview_kind && (
        <button
          className={compact ? 'icon-btn' : 'icon-btn'}
          onClick={(event) => {
            event.stopPropagation()
            openPreviewButton(entry)
          }}
          title={entry.preview_kind === 'image' ? '查看图片' : '预览'}
          aria-label={`预览 ${entry.name}`}
        >
          <Eye size={compact ? 15 : 17} />
        </button>
      )}
      {!entry.is_dir && info.permissions.download && (
        <a
          className="icon-btn"
          href={fileUrl(info, entry.path, 'download')}
          title="下载"
          aria-label={`下载 ${entry.name}`}
          onClick={(event) => event.stopPropagation()}
        >
          <Download size={compact ? 15 : 17} />
        </a>
      )}
    </div>
  )

  const renderTile = (entry: ShareEntry) => {
    const checked = selected.has(entry.path)
    const showPreview = !entry.is_dir && info.permissions.preview && Boolean(entry.preview_kind)
    return (
      <article
        className={`tile-card ${checked ? 'selected' : ''} ${viewMode === 'photos' ? 'is-photos' : ''}`}
        key={entry.path}
      >
        <label className="check-cell tile-check">
          <input
            type="checkbox"
            checked={checked}
            onChange={() => toggle(entry.path)}
            aria-label={`选择 ${entry.name}`}
          />
          <span className="check-custom">{checked && <Check size={13} />}</span>
        </label>
        <button className="tile-open" onClick={() => openEntry(entry)} title={entry.name}>
          <span className={`tile-thumb ${entry.is_dir ? 'is-dir' : ''}`}>
            <ShareThumb info={info} entry={entry} size={viewMode === 'photos' ? 480 : 320} />
            {viewMode === 'photos' && <span className="tile-caption">{entry.name}</span>}
          </span>
        </button>
        {viewMode === 'photos' ? (
          <div className="tile-quick">
            {showPreview && (
              <button
                className="tile-quick-btn"
                onClick={() => openPreviewButton(entry)}
                title="预览"
                aria-label={`预览 ${entry.name}`}
              >
                <Eye size={15} />
              </button>
            )}
            {!entry.is_dir && info.permissions.download && (
              <a
                className="tile-quick-btn"
                href={fileUrl(info, entry.path, 'download')}
                title="下载"
                aria-label={`下载 ${entry.name}`}
              >
                <Download size={15} />
              </a>
            )}
          </div>
        ) : (
          <div className="tile-meta">
            <span className="tile-name" title={entry.name}>
              {entry.name}
            </span>
            <div className="tile-meta-row">
              <span className="muted small">
                {entry.is_dir ? '目录' : formatBytes(entry.size)}
              </span>
              {renderEntryActions(entry, true)}
            </div>
          </div>
        )}
      </article>
    )
  }

  return (
    <main className={`dir-page${selected.size > 0 ? ' has-batch' : ''}`}>
      <div className="dir-toolbar">
        <div className="crumbs" aria-label="当前位置">
          <button className="crumb" onClick={() => navigate('')} disabled={!path}>
            {path ? <FolderOpen size={16} /> : <Folder size={16} />}
            <span>{info.title}</span>
          </button>
          {parts.map((part, index) => {
            const target = parts.slice(0, index + 1).join('/')
            const last = index === parts.length - 1
            return (
              <span className="crumb-wrap" key={target}>
                <span className="crumb-sep">/</span>
                <button className="crumb" onClick={() => navigate(target)} disabled={last}>
                  {part}
                </button>
              </span>
            )
          })}
        </div>
        <div className="dir-actions">
          {path && (
            <button
              className="btn btn-ghost btn-small"
              onClick={() => navigate(parts.slice(0, -1).join('/'))}
            >
              <ArrowLeft size={15} /> 上一级
            </button>
          )}
          {info.permissions.download && info.permissions.bundle && (
            <button
              className="btn btn-primary btn-small"
              onClick={() => void downloadSelected()}
              disabled={selected.size === 0 || bundleBusy}
            >
              {bundleBusy ? <LoaderCircle className="spin" size={15} /> : <Download size={15} />}
              下载所选{selected.size > 0 ? ` (${selected.size})` : ''}
            </button>
          )}
        </div>
      </div>

      <div className="dir-controls">
        <div className="search-box">
          <Search size={15} />
          <input
            type="search"
            value={search}
            placeholder="搜索当前目录"
            aria-label="搜索当前目录"
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && (
            <button className="search-clear" onClick={() => setSearch('')} aria-label="清空搜索">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="sort-box">
          <ArrowUpDown size={14} />
          <select
            aria-label="排序方式"
            value={`${sortField}:${sortDir}`}
            onChange={(event) => {
              const [field, dir] = event.target.value.split(':') as [SortField, SortDir]
              setSortField(field)
              setSortDir(dir)
            }}
          >
            <option value="name:asc">名称 A → Z</option>
            <option value="name:desc">名称 Z → A</option>
            <option value="mtime:desc">修改时间 新 → 旧</option>
            <option value="mtime:asc">修改时间 旧 → 新</option>
            <option value="size:desc">大小 大 → 小</option>
            <option value="size:asc">大小 小 → 大</option>
          </select>
        </div>
      </div>

      {(bundleBusy || bundleNotice || bundleError) && (
        <div
          className={`alert ${bundleError ? 'alert-error' : bundleBusy ? 'alert-info' : 'alert-success'}`}
          role={bundleError ? 'alert' : 'status'}
        >
          <div className="alert-row">
            <span className="alert-text">
              {bundleBusy && <LoaderCircle className="spin" size={15} />}
              {bundleError || bundleNotice}
            </span>
            <span className="alert-actions">
              {bundleBusy ? (
                <button className="link-btn" onClick={cancelBundle}>
                  取消
                </button>
              ) : (
                <>
                  {selected.size > 0 && (
                    <button
                      className="link-btn"
                      onClick={() => void downloadSelected()}
                    >
                      重试
                    </button>
                  )}
                  {!bundleError && (
                    <button
                      className="link-btn"
                      onClick={() => {
                        setBundleNotice('')
                        setBundleDone(false)
                      }}
                    >
                      关闭
                    </button>
                  )}
                </>
              )}
            </span>
          </div>
        </div>
      )}

      <section className="dir-card">
        {loading ? (
          <Loading />
        ) : error ? (
          <div className="empty-state">
            <p>{error}</p>
            <button className="btn btn-ghost" onClick={() => setReloadKey((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : entries.length === 0 ? (
          <div className="empty-state">
            <Folder size={36} />
            <p>这个目录里没有可显示的文件</p>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="empty-state">
            <Search size={32} />
            <p>没有找到匹配「{search}」的文件</p>
            <button className="btn btn-ghost btn-small" onClick={() => setSearch('')}>
              清空搜索
            </button>
          </div>
        ) : viewMode === 'list' ? (
          <>
            <div className="list-head">
              <label className="check-cell">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleAll}
                  aria-label="全选当前目录"
                />
                <span className="check-custom">{allSelected && <Check size={13} />}</span>
                <span className="muted small">全选</span>
              </label>
              <span className="muted small">名称</span>
              <span className="muted small size-col">大小</span>
              <span />
            </div>
            <ul className="entry-list">
              {filteredEntries.map((entry) => {
                const checked = selected.has(entry.path)
                return (
                  <li className="entry-row" key={entry.path}>
                    <label className="check-cell">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(entry.path)}
                        aria-label={`选择 ${entry.name}`}
                      />
                      <span className="check-custom">{checked && <Check size={13} />}</span>
                    </label>
                    <button className="entry-main" onClick={() => openEntry(entry)} title={entry.name}>
                      <span className={`entry-icon ${entry.is_dir ? 'is-dir' : ''}`}>
                        <EntryIcon entry={entry} />
                      </span>
                      <span className="entry-name">{entry.name}</span>
                      <span className="muted small size-col">
                        {entry.is_dir ? '目录' : formatBytes(entry.size)}
                      </span>
                    </button>
                    {renderEntryActions(entry)}
                  </li>
                )
              })}
            </ul>
          </>
        ) : viewMode === 'photos' && photoGroups ? (
          <div className="photo-wall">
            {photoGroups.map((group) => (
              <section className="photo-group" key={group.key}>
                <div className="photo-group-head">
                  <span>{group.label}</span>
                  <span className="muted small">{group.entries.length} 项</span>
                </div>
                <div className="tile-grid is-photos">{group.entries.map(renderTile)}</div>
              </section>
            ))}
          </div>
        ) : (
          <>
            <div className="gallery-head">
              <label className="check-cell">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleAll}
                  aria-label="全选当前目录"
                />
                <span className="check-custom">{allSelected && <Check size={13} />}</span>
                <span className="muted small">全选</span>
              </label>
              <span className="view-badge muted small">
                {viewMode === 'photos' ? <Images size={14} /> : <LayoutGrid size={14} />}
                {viewMode === 'photos' ? '照片墙' : '网格'}
              </span>
            </div>
            <div className={`tile-grid ${viewMode === 'photos' ? 'is-photos' : 'is-grid'}`}>
              {filteredEntries.map(renderTile)}
            </div>
          </>
        )}
        {truncated && <div className="note">目录内容较多，只显示了前面一部分。</div>}
      </section>

      <div className="dir-foot muted small">
        {formatExpiry(info.expires_at)} · 选择文件或文件夹后可打包下载
      </div>

      {selected.size > 0 && (
        <div className="batch-bar" role="region" aria-label="批量操作">
          <span className="batch-count">已选 {selected.size} 项</span>
          <button className="btn btn-ghost btn-small" onClick={toggleAll}>
            {allSelected ? '取消全选' : '全选'}
          </button>
          {info.permissions.download && info.permissions.bundle && (
            <button
              className="btn btn-primary btn-small"
              disabled={bundleBusy}
              onClick={() => void downloadSelected()}
            >
              {bundleBusy ? <LoaderCircle className="spin" size={15} /> : <Download size={15} />}
              打包下载
            </button>
          )}
          <button className="btn btn-ghost btn-small" onClick={() => setSelected(new Set())}>
            取消
          </button>
        </div>
      )}

      {lightboxPath && imageEntries.some((entry) => entry.path === lightboxPath) && (
        <ImageLightbox
          slides={lightboxSlides}
          index={lightboxIndex}
          allowDownload={info.permissions.download}
          onClose={() => setLightboxPath(null)}
          onIndexChange={(nextIndex) => {
            const next = imageEntries[nextIndex]
            if (next) setLightboxPath(next.path)
          }}
        />
      )}

      {preview && (
        <SharePreviewModal
          info={info}
          entry={preview}
          entries={entries}
          playlist={
            preview.preview_kind === 'video'
              ? videoEntries
              : preview.preview_kind === 'audio'
                ? audioEntries
                : undefined
          }
          onSelectEntry={(next) => setPreview(next)}
          onClose={() => setPreview(null)}
        />
      )}
    </main>
  )
}
