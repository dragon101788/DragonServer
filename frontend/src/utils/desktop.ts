import { serverOrigin } from '../api/http'
import { getStoredToken } from '../api/token'
import type { Entry } from '../api/types'
import type {
  DragonDesktopCopyResult,
  DragonDesktopPasteResult,
} from '../types/desktop'

/** 只有 DragonClient（Electron 客户端）注入的 preload 才提供原生剪贴板桥。 */
export function isDesktop(): boolean {
  return Boolean(window.dragonDesktop?.isDesktop)
}

export async function copyToSystemClipboard(entries: Entry[]): Promise<DragonDesktopCopyResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge || !token || !entries.length) {
    return { ok: false, error: '桌面剪贴板不可用' }
  }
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
  }
}

export async function importFromSystemClipboard(
  target: string,
): Promise<DragonDesktopPasteResult> {
  const bridge = window.dragonDesktop
  const token = getStoredToken()
  if (!bridge || !token) return { status: 'empty' }
  try {
    return await bridge.pasteFiles(target, token, serverOrigin())
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) }
  }
}
