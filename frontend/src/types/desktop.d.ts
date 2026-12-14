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

export interface DragonOpenWithApp {
  id: string
  name: string
  isDefault?: boolean
}

export interface DragonOpenWithListResult {
  ok: boolean
  apps: DragonOpenWithApp[]
  preferred?: string | null
  error?: string
}

export type DragonOpenWithMode = 'default' | 'app' | 'choose'

export interface DragonOpenWithPayload {
  path: string
  mode: DragonOpenWithMode
  appId?: string
  token: string
  apiBase: string
}

export interface DragonOpenWithResult {
  ok: boolean
  error?: string
  preferred?: string | null
  /** 用户在「正在准备文件」阶段主动取消。 */
  canceled?: boolean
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
  /** 云盘 API 根地址（协议 + 主机 + 端口）。 */
  getApiBaseUrl?: () => string
  /** 配置的云盘站点地址。 */
  getPublicUrl?: () => string
  /** 检查客户端界面热更新；结果通过 onUiUpdateResult 回传。 */
  checkUiUpdate?: (manual: boolean) => void
  /** 当前活动界面版本与 APK/内置基线版本（JSON 字符串）。 */
  getUiVersion?: () => string
  /** 订阅界面热更新结果。 */
  onUiUpdateResult?: (
    callback: (status: 'updated' | 'latest' | 'error', manual: boolean) => void,
  ) => void
  offUiUpdateResult?: () => void
  /** 登录后同步云盘域名的 Cookie（跨站媒体/HTML 预览用）。 */
  syncAuthToken?: (token: string) => void
  clearAuthToken?: () => void
  /** 枚举系统里可打开该扩展名的应用与当前记住的偏好。 */
  listOpenWithApps?: (extension: string) => Promise<DragonOpenWithListResult>
  /** 同步读取「扩展名 → 应用」偏好（双击时判定）。 */
  getOpenWithPrefs?: () => Record<string, string>
  /** 用系统默认应用 / 指定应用 / Windows 原生对话框打开。 */
  openWith?: (payload: DragonOpenWithPayload) => Promise<DragonOpenWithResult>
  /** 取消正在准备（下载）的文件；返回是否确实中止了任务。 */
  cancelOpenWith?: () => Promise<{ ok: boolean }>
  /** 忘记某个扩展名的打开方式。 */
  forgetOpenWith?: (extension: string) => Promise<{ ok: boolean; error?: string }>
  onOpenWithProgress?: (callback: (info: { percent: number }) => void) => void
  offOpenWithProgress?: () => void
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
  /** 云盘 API 根地址（协议 + 主机 + 端口）。 */
  getApiBaseUrl?: () => string
  /** 配置的云盘站点地址。 */
  getPublicUrl?: () => string
  /** 登录后把 JWT 同步成云盘域名的 Cookie（跨站媒体请求用）。 */
  syncAuthToken?: (token: string) => void
  clearAuthToken?: () => void
  /** 检查客户端界面热更新；结果回调 window.__dragonUiUpdateResult。 */
  checkUiUpdate?: (manual: boolean) => void
  /** 当前活动界面版本与 APK 基线版本（JSON 字符串）。 */
  getUiVersion?: () => string
  hasStorageAccess?: () => boolean
  requestStorageAccess?: () => void
  openLocalFile?: (absolutePath: string) => void
  shareLocalFile?: (absolutePath: string) => void
  /** 下载云盘 APK 到 Download 目录并打开安装器；进度回调 window.__dragonApkProgress。 */
  downloadAndInstallApk?: (url: string, fileName: string) => boolean
  /** 是否已允许安装 APK（自更新、装包都依赖它）。 */
  canInstallApk?: () => boolean
  requestInstallPermission?: () => boolean
  installLocalApk?: (absolutePath: string) => boolean
  // 音乐播放：Media3 前台服务
  musicLoad?: (json: string) => void
  musicPlay?: () => void
  musicPause?: () => void
  musicPlayIndex?: (index: number, play: boolean) => void
  musicNext?: () => void
  musicPrevious?: () => void
  musicSeek?: (positionMs: number) => void
  musicSetMode?: (mode: string) => void
  musicSetVolume?: (volume: number) => void
  musicGetState?: () => string
  musicStop?: () => void
  musicUpdateMetadata?: (index: number, json: string) => void
  enterMusicPip?: () => void
}

interface DocumentPictureInPictureBridge {
  requestWindow(options?: {
    width?: number
    height?: number
    disallowReturnToOpener?: boolean
  }): Promise<Window>
  window: Window | null
}

declare global {
  interface Window {
    dragonDesktop?: DragonDesktopBridge
    DragonAndroid?: AndroidBridge
    documentPictureInPicture?: DocumentPictureInPictureBridge
    /** Android 原生返回键：网页返回 'handled' 表示已消费，'exit' 表示退出 App。 */
    __dragonHandleBack?: () => string
    /** 从系统设置返回后，原生通知权限状态可能已变化。 */
    __dragonStorageChanged?: () => void
    /** 界面热更新检查结果。 */
    __dragonUiUpdateResult?: (status: 'updated' | 'latest' | 'error', manual: boolean) => void
    /** Android 音乐服务状态回调（JSON）。 */
    __dragonMusicState?: (json: string) => void
    /** Android 进入/退出画中画。 */
    __dragonPipChanged?: (active: boolean) => void
    /** 云盘 APK 下载进度（0~100）。 */
    __dragonApkProgress?: (percent: number) => void
    /** 云盘 APK 下载/安装结果。 */
    __dragonApkResult?: (ok: boolean, message?: string) => void
  }
}
