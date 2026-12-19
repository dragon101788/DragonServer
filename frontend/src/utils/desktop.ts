import { serverOrigin } from '../api/http'
import { getStoredToken } from '../api/token'
import type { Entry } from '../api/types'
import type {
  DragonClipboardProgress,
  DragonDesktopCopyResult,
  DragonDesktopPasteResult,
  DragonDragOutProgress,
  DragonDragOutResult,
} from '../types/desktop'
import i18n from '../i18n'

/** 只有 DragonClient（Electron 客户端）注入的 preload 才提供原生剪贴板桥。 */
export function isDesktop(): boolean {
  return Boolean(window.dragonDesktop?.isDesktop)
}

export async function copyToSystemClipboard(
  entries: Entry[],
  onProgress?: (info: DragonClipboardProgress) => void,
): Promise<DragonDesktopCopyResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge || !token || !entries.length) {
    return { ok: false, error: i18n.t('桌面剪贴板不可用') }
  }
  let active = true
  const handler = (info: DragonClipboardProgress) => {
    if (!active) return
    try {
      onProgress?.(info)
    } catch {
      /* 进度回调异常不影响复制 */
    }
  }
  bridge.onCopyFilesProgress?.(handler)
  try {
    return await bridge.copyFiles(
      entries.map((entry) => ({
        path: entry.path,
        name: entry.name,
        type: entry.type,
      })),
      token,
      serverOrigin(),
    )
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    active = false
    bridge.offCopyFilesProgress?.()
  }
}

export function cancelCopyToSystemClipboard(): void {
  window.dragonDesktop?.cancelCopyFiles?.()
}

export async function importFromSystemClipboard(
  target: string,
  onProgress?: (info: DragonClipboardProgress) => void,
): Promise<DragonDesktopPasteResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge || !token) return { status: 'empty' }
  let active = true
  const handler = (info: DragonClipboardProgress) => {
    if (!active) return
    try {
      onProgress?.(info)
    } catch {
      /* 进度回调异常不影响粘贴 */
    }
  }
  bridge.onPasteFilesProgress?.(handler)
  try {
    return await bridge.pasteFiles(target, token, serverOrigin())
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) }
  } finally {
    active = false
    bridge.offPasteFilesProgress?.()
  }
}

export function cancelImportFromSystemClipboard(): void {
  window.dragonDesktop?.cancelPasteFiles?.()
}

/** 新版 DragonClient 才支持把云盘文件拖到系统。 */
export function isDesktopDragOutAvailable(): boolean {
  return Boolean(
    window.dragonDesktop?.isDesktop
    && typeof window.dragonDesktop?.dragOut === 'function',
  )
}

export async function startDragOut(entries: Entry[]): Promise<DragonDragOutResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge?.dragOut) return { ok: false, error: i18n.t('当前客户端版本不支持拖出文件') }
  if (!token) return { ok: false, error: i18n.t('登录状态异常') }
  try {
    return await bridge.dragOut(
      entries.map((entry) => ({
        path: entry.path,
        name: entry.name,
        type: entry.type,
        size: entry.size,
        modified: entry.modified,
      })),
      token,
      serverOrigin(),
    )
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 下载已经完成，立刻发起原生拖拽（必须在鼠标按住时调用）。 */
export async function startDragOutSession(): Promise<DragonDragOutResult> {
  const bridge = window.dragonDesktop
  if (!bridge?.startDragOut) return { ok: false, error: i18n.t('当前客户端版本不支持拖出文件') }
  try {
    return await bridge.startDragOut()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function subscribeDragOutProgress(
  callback: (info: DragonDragOutProgress) => void,
): () => void {
  const bridge = window.dragonDesktop
  bridge?.onDragOutProgress?.(callback)
  return () => bridge?.offDragOutProgress?.()
}

/** 判断拖入的本地文件是否来自本应用刚刚的拖出会话，返回对应的云盘路径。 */
export async function resolveDragOutPaths(files: File[] | FileList): Promise<string[]> {
  const bridge = window.dragonDesktop
  if (!bridge?.pathsForFiles || !bridge?.resolveDragOut) return []
  const paths = bridge.pathsForFiles(files)
  if (!paths.length) return []
  try {
    const result = await bridge.resolveDragOut(paths)
    return result.entries?.map((entry) => entry.path) ?? []
  } catch {
    return []
  }
}
