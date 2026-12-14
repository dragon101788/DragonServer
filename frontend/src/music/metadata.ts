import { parseBlob, selectCover } from 'music-metadata'
import { dirname, thumbUrl, webdavUrl } from '../api/webdav'
import { canCachePreview, getCachedEntryBlob } from '../cache/fileCache'
import type { MusicTrack, TrackInfo } from './types'

const MAX_META_BYTES = 4 * 1024 * 1024
const coverCache = new Map<string, string>()
const embeddedLyricsCache = new Map<string, string | null>()

function clean(value: string): string {
  return value.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 文件名兜底：`标题-歌手-123-320.mp3`。 */
export function fallbackInfo(name: string): { title: string; artist: string } {
  const stem = name.replace(/\.[^.]+$/, '')
  const parts = stem.split('-').map(clean).filter(Boolean)
  const title = parts[0] || stem || name
  let artist = ''
  if (parts.length > 1 && !/^\d+$/.test(parts[1])) artist = parts[1]
  return { title, artist }
}

export function folderCoverUrl(path: string): string {
  return thumbUrl(dirname(path), 512, undefined, true)
}

/** 拉取文件开头几 MB，足够解析 ID3/FLAC/Vorbis 元数据，避免整首下载。 */
async function fetchHead(url: string): Promise<Blob | null> {
  try {
    const response = await fetch(url, {
      headers: { Range: `bytes=0-${MAX_META_BYTES - 1}` },
    })
    if (!response.ok) return null
    if (!response.body) return response.blob()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (total < MAX_META_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      total += value.byteLength
      if (total >= MAX_META_BYTES) {
        try {
          await reader.cancel()
        } catch {
          /* 已经读完 */
        }
        break
      }
    }
    const type = response.headers.get('content-type') || undefined
    return new Blob(chunks as BlobPart[], { type })
  } catch {
    return null
  }
}

function lyricsFromTags(
  tags: Awaited<ReturnType<typeof parseBlob>>['common']['lyrics'],
): string | null {
  if (!tags?.length) return null
  for (const tag of tags) {
    if (Array.isArray(tag.syncText) && tag.syncText.length) {
      return tag.syncText
        .filter((line) => typeof line.text === 'string')
        .map((line) => {
          const timestamp = Math.max(0, Number(line.timestamp) || 0)
          const minutes = Math.floor(timestamp / 60000)
          const seconds = (timestamp % 60000) / 1000
          return `[${String(minutes).padStart(2, '0')}:${seconds
            .toFixed(2)
            .padStart(5, '0')}] ${line.text}`
        })
        .join('\n')
    }
    if (tag.text?.trim()) return tag.text
  }
  return null
}

export interface LoadedTrackInfo {
  info: TrackInfo
  /** 内嵌歌词原文（LRC 或纯文本）；没有则为 null。 */
  embeddedLyrics: string | null
  /** 标签里的时长（秒），用于在线歌词匹配。 */
  duration: number
}

export function cachedEmbeddedLyrics(path: string): string | null {
  return embeddedLyricsCache.get(path) ?? null
}

export async function loadTrackInfo(track: MusicTrack): Promise<LoadedTrackInfo> {
  const fallback = fallbackInfo(track.name)
  const info: TrackInfo = {
    title: track.title || fallback.title,
    artist: track.artist || fallback.artist,
    album: track.album || '',
    coverUrl: coverCache.get(track.path) || folderCoverUrl(track.path),
  }

  const cacheEntry = {
    path: track.path,
    size: track.size ?? 0,
    modified: track.modified,
    type: 'file' as const,
  }
  let blob: Blob | null = null
  if (canCachePreview(cacheEntry, 'audio')) {
    const cached = await getCachedEntryBlob(cacheEntry, 'audio')
    if (cached) blob = cached.slice(0, MAX_META_BYTES)
  }
  if (!blob) blob = await fetchHead(webdavUrl(track.path))
  if (!blob) return { info, embeddedLyrics: null, duration: 0 }

  let parsed
  try {
    parsed = await parseBlob(blob)
  } catch {
    return { info, embeddedLyrics: null, duration: 0 }
  }

  const common = parsed.common
  info.title = common.title?.trim() || fallback.title
  info.artist = common.artist?.trim() || fallback.artist
  info.album = common.album?.trim() || ''

  const duration = Number(parsed.format?.duration) || 0
  const picture = selectCover(common.picture)
  if (picture?.data?.length) {
    try {
      const url = URL.createObjectURL(
        new Blob([picture.data as BlobPart], {
          type: picture.format || 'image/jpeg',
        }),
      )
      const previous = coverCache.get(track.path)
      if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous)
      coverCache.set(track.path, url)
      info.coverUrl = url
    } catch {
      /* 封面解析失败时继续用文件夹缩略图 */
    }
  }

  const embeddedLyrics = lyricsFromTags(common.lyrics)
  embeddedLyricsCache.set(track.path, embeddedLyrics)
  return { info, embeddedLyrics, duration }
}

export function releaseTrackCover(path: string): void {
  const url = coverCache.get(path)
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url)
  coverCache.delete(path)
}
