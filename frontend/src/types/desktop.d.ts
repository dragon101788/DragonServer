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
}

declare global {
  interface Window {
    dragonDesktop?: DragonDesktopBridge
    DragonAndroid?: AndroidBridge
  }
}
