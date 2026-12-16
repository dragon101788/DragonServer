import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpDown,
  Download,
  FileAudio,
  Play,
  Search,
  X,
} from 'lucide-react'
import {
  api,
  failureMessage,
  fileUrl,
  formatBytes,
  formatDate,
  formatExpiry,
  isMediaEntry,
  previewLabel,
  sortEntries,
  type ShareEntry,
  type ShareInfo,
  type SortDir,
  type SortField,
} from './api'
import { Loading, ShareThumb } from './ui'
import { ShareAudioPlayer } from './AudioPlayer'
import { ShareVideoPlayer, resolveSubtitles } from './Preview'

/** 方案 A：类 B 站影音视图，只展示当前目录里的视频和音乐，不递归子目录、没有弹幕。 */
export function TheaterPage({
  info,
  onFatal,
}: {
  info: ShareInfo
  onFatal: (kind: 'expired' | 'invalid') => void
}) {
  const [entries, setEntries] = useState<ShareEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [currentPath, setCurrentPath] = useState(
    () => new URLSearchParams(window.location.search).get('play') || '',
  )
  const [search, setSearch] = useState('')
  const [sortField, setSortField] = useState<SortField>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [reloadKey, setReloadKey] = useState(0)
  const seq = useRef(0)

  const handleFailure = useCallback(
    (reason: unknown): string => failureMessage(reason, onFatal),
    [onFatal],
  )

  useEffect(() => {
    const current = ++seq.current
    setLoading(true)
    setError('')
    api<{ entries: ShareEntry[]; truncated: boolean }>(
      `/api/share/${encodeURIComponent(info.id)}/list?path=`,
    )
      .then((data) => {
        if (current !== seq.current) return
        const list = (data.entries || []).filter(isMediaEntry)
        setEntries(list)
        const urlPlay = new URLSearchParams(window.location.search).get('play') || ''
        setCurrentPath((previous) => {
          if (previous && list.some((entry) => entry.path === previous)) return previous
          if (urlPlay && list.some((entry) => entry.path === urlPlay)) return urlPlay
          return list[0]?.path || ''
        })
      })
      .catch((reason) => {
        if (current !== seq.current) return
        setEntries([])
        setError(handleFailure(reason))
      })
      .finally(() => {
        if (current === seq.current) setLoading(false)
      })
  }, [info.id, handleFailure, reloadKey])

  const sortedEntries = useMemo(
    () => sortEntries(entries, sortField, sortDir),
    [entries, sortField, sortDir],
  )

  const filteredEntries = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return sortedEntries
    return sortedEntries.filter((entry) => entry.name.toLowerCase().includes(keyword))
  }, [sortedEntries, search])

  const orderByPath = useMemo(
    () => new Map(sortedEntries.map((entry, index) => [entry.path, index + 1])),
    [sortedEntries],
  )

  const currentEntry = useMemo(
    () => sortedEntries.find((entry) => entry.path === currentPath) ?? sortedEntries[0] ?? null,
    [sortedEntries, currentPath],
  )

  const rememberCurrent = useCallback((entryPath: string) => {
    try {
      const url = new URL(window.location.href)
      if (entryPath) url.searchParams.set('play', entryPath)
      else url.searchParams.delete('play')
      window.history.replaceState(window.history.state, '', url.toString())
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    if (!currentEntry) return
    rememberCurrent(currentEntry.path)
  }, [currentEntry, rememberCurrent])

  const selectEntry = useCallback(
    (entry: ShareEntry) => {
      setCurrentPath(entry.path)
      rememberCurrent(entry.path)
    },
    [rememberCurrent],
  )

  const subtitles = useMemo(
    () =>
      currentEntry && currentEntry.preview_kind === 'video'
        ? resolveSubtitles(info, currentEntry, entries)
        : [],
    [info, currentEntry, entries],
  )

  if (loading) {
    return (
      <main className="theater-page">
        <Loading label="正在加载影音列表…" />
      </main>
    )
  }

  if (error) {
    return (
      <main className="theater-page">
        <div className="empty-state theater-empty">
          <p>{error}</p>
          <button className="btn btn-ghost" onClick={() => setReloadKey((value) => value + 1)}>
            重试
          </button>
        </div>
      </main>
    )
  }

  if (!currentEntry) {
    return (
      <main className="theater-page">
        <div className="empty-state theater-empty">
          <FileAudio size={40} />
          <p>这个文件夹里还没有可以分享的视频或音乐</p>
          <span className="muted small">{formatExpiry(info.expires_at)}</span>
        </div>
      </main>
    )
  }

  return (
    <main className="theater-page">
      <div className="theater-grid">
        <section className="theater-main">
          <div className="theater-player-card">
            {!info.permissions.preview ? (
              <div className="theater-unavailable">
                <p>分享者没有开放在线播放。</p>
                {info.permissions.download && (
                  <a
                    className="btn btn-primary btn-small"
                    href={fileUrl(info, currentEntry.path, 'download')}
                  >
                    <Download size={15} /> 下载文件
                  </a>
                )}
              </div>
            ) : currentEntry.preview_kind === 'video' ? (
              <ShareVideoPlayer
                info={info}
                entry={currentEntry}
                playlist={sortedEntries}
                subtitles={subtitles}
                onSelect={selectEntry}
                embedded
                resumeKeyPrefix={`dragon.share.${info.id}`}
              />
            ) : (
              <ShareAudioPlayer
                info={info}
                entry={currentEntry}
                playlist={sortedEntries}
                onSelect={selectEntry}
                embedded
                resumeKeyPrefix={`dragon.share.${info.id}`}
              />
            )}
          </div>

          <div className="theater-info">
            <div className="theater-info-head">
              <h1 title={currentEntry.name}>{currentEntry.name}</h1>
              {info.permissions.download && (
                <a
                  className="btn btn-primary btn-small theater-download-btn"
                  href={fileUrl(info, currentEntry.path, 'download')}
                >
                  <Download size={15} /> 下载
                </a>
              )}
            </div>
            <div className="theater-meta">
              <span className="tag">{previewLabel(currentEntry.preview_kind)}</span>
              <span>{formatBytes(currentEntry.size)}</span>
              {currentEntry.mtime > 0 && (
                <span className="theater-meta-extra">修改于 {formatDate(currentEntry.mtime)}</span>
              )}
              <span className="theater-meta-extra">{formatExpiry(info.expires_at)}</span>
            </div>
            <p className="theater-hint muted small">
              按列表顺序播放 · 播放器内可切换随机播放 · 同目录视频与音乐共 {sortedEntries.length} 项
            </p>
          </div>
        </section>

        <aside className="theater-playlist" aria-label="播放列表">
          <div className="playlist-head">
            <div className="playlist-title">
              <h2>播放列表</h2>
              <span className="muted small">
                {info.title} · 共 {sortedEntries.length} 项
              </span>
            </div>
            <div className="playlist-controls">
              <div className="search-box compact">
                <Search size={14} />
                <input
                  type="search"
                  value={search}
                  placeholder="搜索影音"
                  aria-label="搜索播放列表"
                  onChange={(event) => setSearch(event.target.value)}
                />
                {search && (
                  <button className="search-clear" onClick={() => setSearch('')} aria-label="清空搜索">
                    <X size={13} />
                  </button>
                )}
              </div>
              <div className="sort-box compact">
                <ArrowUpDown size={13} />
                <select
                  aria-label="播放列表排序"
                  value={`${sortField}:${sortDir}`}
                  onChange={(event) => {
                    const [field, dir] = event.target.value.split(':') as [SortField, SortDir]
                    setSortField(field)
                    setSortDir(dir)
                  }}
                >
                  <option value="name:asc">名称 A → Z</option>
                  <option value="name:desc">名称 Z → A</option>
                  <option value="mtime:desc">新 → 旧</option>
                  <option value="mtime:asc">旧 → 新</option>
                  <option value="size:desc">大 → 小</option>
                  <option value="size:asc">小 → 大</option>
                </select>
              </div>
            </div>
          </div>
          {filteredEntries.length === 0 ? (
            <div className="playlist-empty">
              <p>没有匹配「{search}」的视频或音乐</p>
              <button className="btn btn-ghost btn-small" onClick={() => setSearch('')}>
                清空搜索
              </button>
            </div>
          ) : (
            <ul className="playlist-list">
              {filteredEntries.map((entry) => {
                const active = entry.path === currentEntry.path
                const isVideo = entry.preview_kind === 'video'
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      className={`playlist-item${active ? ' active' : ''}`}
                      onClick={() => selectEntry(entry)}
                      aria-current={active ? 'true' : undefined}
                    >
                      <span className="playlist-order">{orderByPath.get(entry.path)}</span>
                      <span className={`playlist-thumb${isVideo ? '' : ' is-audio'}`}>
                        {isVideo ? (
                          <ShareThumb info={info} entry={entry} size={120} />
                        ) : (
                          <FileAudio size={24} />
                        )}
                      </span>
                      <span className="playlist-text">
                        <span className="playlist-name" title={entry.name}>
                          {entry.name}
                        </span>
                        <span className="playlist-meta">
                          {isVideo ? '视频' : '音乐'} · {formatBytes(entry.size)}
                        </span>
                      </span>
                      {active && (
                        <span className="playlist-current" aria-label="正在播放">
                          <Play size={14} />
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>
      </div>
    </main>
  )
}
