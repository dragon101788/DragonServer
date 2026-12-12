export {}

export interface DragonDesktopEntry {
  path: string
  name: string
  type: 'file' | 'directory'
}

export interface DragonDesktopCopyResult {
  ok: boolean
  count?: number
  failed?: number
  error?: string
}

export type DragonDesktopPasteStatus = 'empty' | 'self' | 'imported' | 'error'

export interface DragonDesktopPasteResult {
  status: DragonDesktopPasteStatus
  imported?: string[]
  failed?: { name: string; error: string }[]
  error?: string
}

export interface DragonDesktopBridge {
  isDesktop: true
  copyFiles: (
    entries: DragonDesktopEntry[],
    token: string,
    apiBase: string,
  ) => Promise<DragonDesktopCopyResult>
  pasteFiles: (
    target: string,
    token: string,
    apiBase: string,
  ) => Promise<DragonDesktopPasteResult>
  openSettings?: () => void
}

export interface AndroidBridge {
  openSettings: () => void
  /** 视频手势：窗口背光亮度，0.01~1。 */
  setBrightness?: (value: number) => void
  resetBrightness?: () => void
  /** 当前系统亮度（0.01~1）。 */
  getBrightness?: () => number
  /** 'landscape' | 'portrait' | 'auto' */
  setOrientation?: (mode: string) => void
  /** 本机文件服务：http://127.0.0.1:<port>/t/<token>，不可用时为空字符串。 */
  getLocalServerUrl?: () => string
  hasStorageAccess?: () => boolean
  requestStorageAccess?: () => void
  openLocalFile?: (absolutePath: string) => void
  shareLocalFile?: (absolutePath: string) => void
}

declare global {
  interface Window {
    dragonDesktop?: DragonDesktopBridge
    DragonAndroid?: AndroidBridge
    /** Android 原生返回键：网页返回 'handled' 表示已消费，'exit' 表示退出 App。 */
    __dragonHandleBack?: () => string
    /** 从系统设置返回后，原生通知权限状态可能已变化。 */
    __dragonStorageChanged?: () => void
  }
}
