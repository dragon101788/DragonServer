import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp } from 'antd'
import type { Entry } from '../../api/types'
import { remove, thumbUrl, webdavUrl } from '../../api/webdav'
import { ensureRemoteBlobUrl, isRemotePath } from '../../api/remote'
import { resolveMediaSource } from '../../cache/fileCache'
import { previewKind } from '../../utils/preview'
import {
  VideoPlayer,
  type VideoPlayerEntry,
  type VideoPlayerSource,
  type VideoPlayerSubtitle,
} from './VideoPlayer'

interface VideoViewerProps {
  entry: Entry
  entries: Entry[]
  onSelect: (entry: Entry) => void
  onDeleted: () => void
  onPipChange?: (active: boolean) => void
  onClose: () => void
}

const SUBTITLE_EXTENSIONS = ['vtt', 'srt', 'ass'] as const

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

function stemOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(0, index) : name
}

function toPlayerEntry(entry: Entry): VideoPlayerEntry {
  return {
    name: entry.name,
    path: entry.path,
    size: entry.size,
    modified: entry.modified || String(entry.size),
  }
}

/**
 * 主站视频查看器：把主站的云盘条目、本地缓存、字幕发现和删除能力适配到通用 VideoPlayer。
 * 分享页复用同一个 VideoPlayer，只替换数据来源。
 */
export function VideoViewer({
  entry,
  entries,
  onSelect,
  onDeleted,
  onPipChange,
  onClose,
}: VideoViewerProps) {
  const { t } = useTranslation()
  const { modal, message } = AntdApp.useApp()

  const videoEntries = useMemo(() => {
    const list = entries.filter((item) => previewKind(item) === 'video')
    if (!list.some((item) => item.path === entry.path)) list.unshift(entry)
    return list
  }, [entries, entry])

  const entryByPath = useMemo(
    () => new Map(videoEntries.map((item) => [item.path, item])),
    [videoEntries],
  )

  const subtitleTracks = useMemo<VideoPlayerSubtitle[]>(() => {
    const stem = stemOf(entry.name)
    return entries
      .filter((item) => {
        if (item.type !== 'file') return false
        const extension = extensionOf(item.name)
        if (!SUBTITLE_EXTENSIONS.includes(extension as (typeof SUBTITLE_EXTENSIONS)[number])) {
          return false
        }
        return item.name === `${stem}.${extension}` || item.name.startsWith(`${stem}.`)
      })
      .map((item) => {
        const extension = extensionOf(item.name) as VideoPlayerSubtitle['type']
        const suffix = item.name.slice(stem.length + 1).replace(/\.(vtt|srt|ass)$/i, '')
        return {
          url: webdavUrl(item.path),
          type: extension,
          label: suffix || t('字幕'),
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
  }, [entries, entry.name, t])

  const resolveSource = useCallback(
    async (target: VideoPlayerEntry): Promise<VideoPlayerSource> => {
      let fallback = webdavUrl(target.path)
      if (!fallback && isRemotePath(target.path)) {
        fallback = await ensureRemoteBlobUrl(target.path)
      }
      return resolveMediaSource(
        {
          path: target.path,
          size: target.size ?? 0,
          modified: target.modified ?? '',
          type: 'file',
        },
        'video',
        fallback,
      )
    },
    [],
  )

  const resolvePoster = useCallback(
    (target: VideoPlayerEntry) =>
      thumbUrl(target.path, 512, target.modified || String(target.size ?? 0)),
    [],
  )

  const handleSelect = useCallback(
    (target: VideoPlayerEntry) => {
      const original = entryByPath.get(target.path)
      if (original) onSelect(original)
    },
    [entryByPath, onSelect],
  )

  const removeWithRetry = useCallback(async (path: string): Promise<{ ok: boolean; error?: string }> => {
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await remove(path)
        return { ok: true }
      } catch (error) {
        lastError = error
        if (attempt < 2) {
          await new Promise((resolve) => window.setTimeout(resolve, 400))
        }
      }
    }
    return {
      ok: false,
      error: lastError instanceof Error ? lastError.message : t('删除失败'),
    }
  }, [t])

  const handleDelete = useCallback(
    (target: VideoPlayerEntry) => {
      const index = videoEntries.findIndex((item) => item.path === target.path)
      const fallback =
        index >= 0 ? (videoEntries[index + 1] ?? videoEntries[index - 1] ?? null) : null
      if (document.fullscreenElement) {
        void document.exitFullscreen()
      }
      modal.confirm({
        title: t('删除「{{name}}」？', { name: target.name }),
        content: t('视频文件将被永久删除，且不可恢复。'),
        okText: t('删除'),
        cancelText: t('取消'),
        okButtonProps: { danger: true },
        onOk: async () => {
          // 先切走/关闭，让 ArtPlayer 释放 Windows 文件句柄，再删除。
          if (fallback) {
            onSelect(fallback)
          } else {
            onClose()
          }
          await new Promise((resolve) => window.setTimeout(resolve, 500))
          const result = await removeWithRetry(target.path)
          if (result.ok) {
            message.success(t('已删除'))
            onDeleted()
            return
          }
          message.error(result.error || t('删除失败'))
        },
      })
    },
    [videoEntries, modal, message, onDeleted, onClose, onSelect, removeWithRetry, t],
  )

  // 画中画浮窗点删除：主窗口播放器已释放句柄，这里执行实际删除并刷新列表。
  const handlePipDelete = useCallback(
    async (path: string): Promise<{ ok: boolean; error?: string }> => {
      const result = await removeWithRetry(path)
      if (result.ok) {
        message.success(t('已删除'))
        onDeleted()
        return { ok: true }
      }
      message.error(result.error || t('删除失败'))
      return result
    },
    [removeWithRetry, message, onDeleted, t],
  )

  const playerEntries = useMemo(() => videoEntries.map(toPlayerEntry), [videoEntries])

  return (
    <VideoPlayer
      entry={toPlayerEntry(entry)}
      entries={playerEntries}
      resolveSource={resolveSource}
      resolvePoster={resolvePoster}
      subtitles={subtitleTracks}
      onSelect={handleSelect}
      onDelete={handleDelete}
      onPipDelete={handlePipDelete}
      onPipChange={onPipChange}
      onClose={onClose}
      autoPip
    />
  )
}
