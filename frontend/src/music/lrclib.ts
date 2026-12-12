/**
 * lrclib.net 在线歌词。只在本地没有 .lrc / 内嵌歌词时调用，结果缓存在 localStorage。
 * 请求只包含歌名、歌手和时长，不发送文件或账号信息。
 */
const CACHE_KEY = 'dragon.musicLyricsCache'
const MAX_CACHE = 60
const TIMEOUT_MS = 7000

export interface OnlineLyrics {
  synced: string | null
  plain: string | null
}

interface CacheRecord extends OnlineLyrics {
  at: number
}

type Cache = Record<string, CacheRecord>

function readCache(): Cache {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Cache
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeCache(cache: Cache): void {
  try {
    const entries = Object.entries(cache)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_CACHE)
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    /* 配额不足时忽略缓存 */
  }
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

function cacheKey(title: string, artist: string): string {
  return `${normalize(title)}|${normalize(artist)}`
}

function pickBest(
  results: {
    trackName?: string
    artistName?: string
    duration?: number
    syncedLyrics?: string | null
    plainLyrics?: string | null
  }[],
  title: string,
  artist: string,
  duration: number,
): OnlineLyrics | null {
  if (!results.length) return null
  const wantTitle = normalize(title)
  const wantArtist = normalize(artist)
  let best: (typeof results)[number] | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (const item of results) {
    if (!item.syncedLyrics && !item.plainLyrics) continue
    const itemTitle = normalize(item.trackName || '')
    const itemArtist = normalize(item.artistName || '')
    let score = 0
    if (itemTitle && itemTitle !== wantTitle) score += 4
    if (wantArtist && itemArtist && itemArtist !== wantArtist) score += 2
    if (duration > 0 && item.duration) {
      score += Math.min(6, Math.abs(item.duration - duration) / 3)
    }
    if (!item.syncedLyrics) score += 0.4
    if (score < bestScore) {
      bestScore = score
      best = item
    }
  }
  if (!best) return null
  return {
    synced: best.syncedLyrics?.trim() || null,
    plain: best.plainLyrics?.trim() || null,
  }
}

export async function fetchOnlineLyrics(
  title: string,
  artist: string,
  duration: number,
): Promise<OnlineLyrics | null> {
  if (!title.trim()) return null
  const key = cacheKey(title, artist)
  const cache = readCache()
  const cached = cache[key]
  if (cached) return { synced: cached.synced, plain: cached.plain }

  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const params = new URLSearchParams({ track_name: title })
    if (artist.trim()) params.set('artist_name', artist.trim())
    const response = await fetch(`https://lrclib.net/api/search?${params.toString()}`, {
      signal: controller.signal,
    })
    if (!response.ok) return null
    const results = (await response.json()) as Parameters<typeof pickBest>[0]
    const lyrics = pickBest(results, title, artist, duration)
    if (!lyrics) return null
    cache[key] = { ...lyrics, at: Date.now() }
    writeCache(cache)
    return lyrics
  } catch {
    return null
  } finally {
    window.clearTimeout(timer)
  }
}
