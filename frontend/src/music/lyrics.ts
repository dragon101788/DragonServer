import { fetchText } from '../api/webdav'
import { fetchOnlineLyrics } from './lrclib'
import type { LyricLine, MusicLyrics, MusicTrack, TrackInfo } from './types'

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const OFFSET_TAG = /\[offset:\s*([+-]?\d+)\s*\]/i

function parseTimestamp(minutes: string, seconds: string, fraction?: string): number {
  const min = Number(minutes) || 0
  const sec = Number(seconds) || 0
  let ms = 0
  if (fraction) {
    ms = fraction.length === 3 ? Number(fraction) : Number(fraction) * (fraction.length === 1 ? 100 : 10)
  }
  return min * 60 + sec + ms / 1000
}

/** 解析 LRC；没有任何时间标签时返回纯文本行（timed=false）。 */
export function parseLyricsText(text: string): { lines: LyricLine[]; timed: boolean } {
  const offsetMatch = text.match(OFFSET_TAG)
  const offset = offsetMatch ? Number(offsetMatch[1]) / 1000 : 0
  const lines: LyricLine[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const tags = Array.from(rawLine.matchAll(TIME_TAG))
    const body = rawLine
      .replace(TIME_TAG, '')
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
      .trim()
    if (!body) continue
    if (!tags.length) {
      lines.push({ time: -1, text: body })
      continue
    }
    for (const tag of tags) {
      lines.push({ time: Math.max(0, parseTimestamp(tag[1], tag[2], tag[3]) + offset), text: body })
    }
  }
  const timed = lines.some((line) => line.time >= 0)
  if (timed) {
    lines.sort((a, b) => a.time - b.time)
    return { lines: lines.filter((line) => line.time >= 0), timed: true }
  }
  return {
    lines: lines.filter((line) => line.text),
    timed: false,
  }
}

export function currentLyricIndex(lines: LyricLine[], position: number): number {
  if (!lines.length) return -1
  let low = 0
  let high = lines.length - 1
  let result = -1
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (lines[mid].time <= position + 0.05) {
      result = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return result
}

function stemOf(path: string): string {
  return path.replace(/\.[^./]+$/, '')
}

function guessLrcPath(path: string): string {
  return `${stemOf(path)}.lrc`
}

async function fetchSidecar(path: string): Promise<string | null> {
  try {
    return await fetchText(path, 512 * 1024)
  } catch {
    return null
  }
}

export interface LyricsRequest {
  track: MusicTrack
  info: TrackInfo
  embedded: string | null
  lrcPath?: string
  duration: number
  online: boolean
}

/**
 * 本地 .lrc → 内嵌歌词 → lrclib。调用方负责在切歌后丢弃过期结果。
 */
export async function loadMusicLyrics({
  track,
  info,
  embedded,
  lrcPath,
  duration,
  online,
}: LyricsRequest): Promise<MusicLyrics> {
  const sidecars = [lrcPath, guessLrcPath(track.path)].filter(
    (path, index, list): path is string => Boolean(path) && list.indexOf(path) === index,
  )
  for (const path of sidecars) {
    const text = await fetchSidecar(path)
    if (text?.trim()) {
      const parsed = parseLyricsText(text)
      if (parsed.lines.length) {
        return { path: track.path, lines: parsed.lines, timed: parsed.timed, source: 'sidecar' }
      }
    }
  }

  if (embedded?.trim()) {
    const parsed = parseLyricsText(embedded)
    if (parsed.lines.length) {
      return { path: track.path, lines: parsed.lines, timed: parsed.timed, source: 'embedded' }
    }
  }

  if (online) {
    const result = await fetchOnlineLyrics(info.title, info.artist, duration)
    const text = result?.synced || result?.plain || ''
    if (text.trim()) {
      const parsed = parseLyricsText(text)
      if (parsed.lines.length) {
        return { path: track.path, lines: parsed.lines, timed: parsed.timed, source: 'online' }
      }
    }
  }

  return { path: track.path, lines: [], timed: false, source: 'none' }
}
