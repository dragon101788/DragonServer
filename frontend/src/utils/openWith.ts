import { useEffect, useState } from 'react'
import { serverOrigin } from '../api/http'
import { getStoredToken } from '../api/token'
import type { Entry } from '../api/types'
import type {
  DragonOpenWithApp,
  DragonOpenWithMode,
  DragonOpenWithResult,
} from '../types/desktop'
import i18n from '../i18n'

export interface OpenWithInfo {
  apps: DragonOpenWithApp[]
  preferred: string | null
}

const EMPTY: OpenWithInfo = { apps: [], preferred: null }
const LIST_TTL = 60_000

const listCache = new Map<string, { at: number; value: OpenWithInfo }>()
const inflight = new Map<string, Promise<OpenWithInfo>>()
let prefsCache: Record<string, string> | null = null

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot).toLowerCase()
}

/** 只有新版 DragonClient 的 preload 才提供「打开方式」桥。 */
export function isDesktopOpenWithAvailable(): boolean {
  return Boolean(
    window.dragonDesktop?.isDesktop
    && typeof window.dragonDesktop?.openWith === 'function'
    && typeof window.dragonDesktop?.listOpenWithApps === 'function',
  )
}

function prefs(): Record<string, string> {
  if (prefsCache === null) {
    try {
      prefsCache = window.dragonDesktop?.getOpenWithPrefs?.() ?? {}
    } catch {
      prefsCache = {}
    }
  }
  return prefsCache
}

/** 双击时用：返回扩展名记住的应用 id 或 __default__。 */
export function preferredAppFor(name: string): string | null {
  const ext = extensionOf(name)
  if (!ext) return null
  return prefs()[ext] || null
}

export function forgetLocalPreference(name: string): void {
  const ext = extensionOf(name)
  if (!ext || prefsCache === null) return
  delete prefsCache[ext]
  listCache.delete(ext)
}

export async function loadOpenWithApps(extension: string): Promise<OpenWithInfo> {
  const bridge = window.dragonDesktop
  const ext = extension.toLowerCase()
  if (!ext || !bridge?.listOpenWithApps) return EMPTY

  const cached = listCache.get(ext)
  if (cached && Date.now() - cached.at < LIST_TTL) return cached.value
  const pending = inflight.get(ext)
  if (pending) return pending

  const task = bridge
    .listOpenWithApps(ext)
    .then((result) => {
      const value: OpenWithInfo = result.ok
        ? { apps: result.apps || [], preferred: result.preferred || null }
        : EMPTY
      listCache.set(ext, { at: Date.now(), value })
      if (value.preferred) {
        prefsCache = { ...prefs(), [ext]: value.preferred }
      }
      return value
    })
    .catch(() => EMPTY)
    .finally(() => inflight.delete(ext))

  inflight.set(ext, task)
  return task
}

export function useOpenWithApps(
  extension: string | null | undefined,
  enabled = true,
): OpenWithInfo {
  const [info, setInfo] = useState<OpenWithInfo>(EMPTY)

  useEffect(() => {
    if (!enabled || !extension || !isDesktopOpenWithAvailable()) {
      setInfo(EMPTY)
      return
    }
    let cancelled = false
    loadOpenWithApps(extension)
      .then((value) => {
        if (!cancelled) setInfo(value)
      })
      .catch(() => {
        /* 枚举失败时只显示基础选项 */
      })
    return () => {
      cancelled = true
    }
  }, [extension, enabled])

  return info
}

export async function openWithExternal(
  entry: Entry,
  mode: DragonOpenWithMode,
  appId?: string,
): Promise<DragonOpenWithResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge?.openWith) return { ok: false, error: i18n.t('当前客户端版本不支持打开方式') }
  if (!token) return { ok: false, error: i18n.t('登录状态异常') }

  try {
    const result = await bridge.openWith({
      path: entry.path,
      mode,
      appId,
      token,
      apiBase: serverOrigin(),
    })
    if (result.ok) {
      const ext = extensionOf(entry.name)
      if (ext) {
        const next = { ...prefs() }
        if (result.preferred) next[ext] = result.preferred
        else delete next[ext]
        prefsCache = next
        listCache.delete(ext)
      }
    } else {
      // 应用可能已被卸载，主进程会清掉失效偏好；前端下次重新同步。
      prefsCache = null
    }
    return result
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function forgetOpenWith(entry: Entry): Promise<{ ok: boolean; error?: string }> {
  const bridge = window.dragonDesktop
  const ext = extensionOf(entry.name)
  if (!bridge?.forgetOpenWith || !ext) return { ok: false, error: i18n.t('当前客户端版本不支持打开方式') }
  try {
    const result = await bridge.forgetOpenWith(ext)
    if (result.ok) {
      forgetLocalPreference(entry.name)
      listCache.delete(ext)
    }
    return result
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function subscribeOpenWithProgress(
  callback: (info: { percent: number }) => void,
): () => void {
  const bridge = window.dragonDesktop
  bridge?.onOpenWithProgress?.(callback)
  return () => bridge?.offOpenWithProgress?.()
}
