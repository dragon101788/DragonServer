import type { ArchiveListing } from '../api/archive'
import type { Entry } from '../api/types'
import { readContentBlob, writeContentBlob } from './blobCache'
import { currentCacheScope } from './dirCache'
import {
  canCachePreview,
  fileCacheVersion,
  maxCacheableFileBytes,
} from './fileCache'

/**
 * 压缩包预览缓存：清单与已预览成员存入「小文件缓存」（分组 archive）。
 * 仅对未设密码的压缩包启用，避免把密码/加密内容错误复用；文件更新后版本号自动换键。
 */

const KEY_VERSION = 1

function keyFor(entry: Pick<Entry, 'path' | 'size' | 'modified'>, kind: string, suffix = ''): string {
  return `archive-${kind}|${KEY_VERSION}|${currentCacheScope()}|${entry.path}|${fileCacheVersion(entry)}${suffix}`
}

export async function loadCachedArchiveListing(entry: Entry): Promise<ArchiveListing | null> {
  if (!canCachePreview(entry, 'archive')) return null
  try {
    const blob = await readContentBlob(keyFor(entry, 'list'))
    if (!blob || blob.size === 0) return null
    const parsed = JSON.parse(await blob.text()) as ArchiveListing | null
    if (!parsed || !Array.isArray(parsed.entries)) return null
    return parsed
  } catch {
    return null
  }
}

export async function saveCachedArchiveListing(
  entry: Entry,
  listing: ArchiveListing,
): Promise<void> {
  if (!canCachePreview(entry, 'archive')) return
  try {
    const blob = new Blob([JSON.stringify(listing)], { type: 'application/json' })
    await writeContentBlob(keyFor(entry, 'list'), blob, 'file', 'archive')
  } catch {
    /* 缓存写入失败不影响预览 */
  }
}

export async function loadCachedArchiveMember(
  entry: Entry,
  member: string,
): Promise<Blob | null> {
  if (!canCachePreview(entry, 'archive')) return null
  try {
    const blob = await readContentBlob(keyFor(entry, 'member', `|${member}`))
    return blob && blob.size > 0 ? blob : null
  } catch {
    return null
  }
}

export async function saveCachedArchiveMember(
  entry: Entry,
  member: string,
  blob: Blob,
): Promise<void> {
  if (!canCachePreview(entry, 'archive')) return
  if (blob.size <= 0 || blob.size > maxCacheableFileBytes()) return
  try {
    await writeContentBlob(keyFor(entry, 'member', `|${member}`), blob, 'file', 'archive')
  } catch {
    /* 缓存写入失败不影响预览 */
  }
}
