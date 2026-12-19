export {}

export interface DragonDesktopEntry {
  path: string
  name: string
  type: 'file' | 'directory'
  size?: number
  modified?: string
}

export interface DragonDesktopCopyResult {
  ok: boolean
  count?: number
  failed?: number
  canceled?: boolean
  error?: string
}

export type DragonDesktopPasteStatus = 'empty' | 'self' | 'imported' | 'canceled' | 'error'

export interface DragonDesktopPasteResult {
  status: DragonDesktopPasteStatus
  imported?: string[]
  failed?: { name: string; error: string }[]
  canceled?: boolean
  error?: string
}

export interface DragonClipboardProgress {
  percent: number
  name?: string
  phase?: 'scan' | 'transfer' | 'done'
  /** 已传输 / 总字节数（新版客户端提供，用于显示速度）。 */
  loaded?: number
  total?: number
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

export interface DragonDragOutProgress {
  percent: number
  name?: string
  /** 文件已准备好，即将发起系统拖拽；前端可以收起进度框。 */
  ready?: boolean
}

export interface DragonDragOutResult {
  ok: boolean
  /** 是否确实发起了拖拽；false 表示文件已准备好但用户提前松手，可再次拖动。 */
  dragged?: boolean
  /** 发起前检测到鼠标已经松开（主进程不会调用 startDrag）。 */
  released?: boolean
  canceled?: boolean
  error?: string
}

export interface DragonDragOutResolveResult {
  /** 拖回窗口的本地文件对应的云盘条目。 */
  entries: DragonDesktopEntry[]
  /** 最近是否有一个拖出会话（用于区分外部文件拖入）。 */
  active: boolean
}

export interface DragonWindowState {
  maximized: boolean
  fullScreen?: boolean
}

export type DragonAppUpdateStatus =
  | 'latest'
  | 'available'
  | 'downloaded'
  | 'installed'
  | 'error'
  | 'busy'

export interface DragonAppUpdateResult {
  status: DragonAppUpdateStatus
  version?: string
  file?: string
  error?: string
  notes?: string[]
  alreadyDownloaded?: boolean
  permissionRequired?: boolean
}

export interface DragonDownloadUpdateResult {
  status: 'downloaded' | 'latest' | 'canceled' | 'error'
  version?: string
  file?: string
  path?: string
  error?: string
}

export type DragonDesktopDownloadState =
  | 'downloading'
  | 'interrupted'
  | 'done'
  | 'canceled'
  | 'error'

export interface DragonDesktopDownloadTask {
  id: string
  name: string
  savePath: string
  received: number
  total: number
  percent: number
  state: DragonDesktopDownloadState
}

export interface DragonUpdateProgress {
  stage?: 'download' | 'verify'
  percent: number
  received?: number
  total?: number
}

export interface DragonUpdatesResult {
  app: DragonAppUpdateResult
  ui: 'updated' | 'latest' | 'error'
  manual?: boolean
}

export interface DragonClientSettingsState {
  ok: boolean
  error?: string
  launchAtStartup?: boolean
  startupSupported?: boolean
  globalShortcut?: string
  globalShortcutEnabled?: boolean
  defaultGlobalShortcut?: string
  shortcutRegistered?: boolean
  shortcutError?: string
}

export interface DragonClientSettingsPatch {
  launchAtStartup?: boolean
  globalShortcutEnabled?: boolean
  globalShortcut?: string
}

export interface DragonLocalEntry {
  name: string
  path: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}

export interface DragonLocalRoots {
  quick: { key: string; path: string }[]
  drives: { id: string; label: string; kind: 'fixed' | 'removable' | 'network'; size: number; free: number }[]
  network: { path: string; label: string }[]
}

/** 桌面端本机文件访问（仅 Windows 可用）。真实读写都在 Electron 主进程。 */
export interface DragonLocalFs {
  roots: () => Promise<DragonLocalRoots>
  list: (nativePath: string) => Promise<{ entries: DragonLocalEntry[] }>
  stat: (nativePath: string) => Promise<DragonLocalEntry>
  /** 生成缩略图：返回 base64 数据与 MIME。 */
  thumb?: (
    nativePath: string,
    size: number,
  ) => Promise<{ data: string; mime?: string }>
  search: (nativePath: string, query: string) => Promise<{ entries: DragonLocalEntry[] }>
  mkdir: (nativePath: string) => Promise<void>
  /** 按偏移写入分块；offset 为 0 时创建/截断文件。 */
  read: (nativePath: string, offset: number, length: number) => Promise<Uint8Array>
  write: (nativePath: string, offset: number, data: Uint8Array) => Promise<void>
  rename: (nativePath: string, newName: string) => Promise<{ path: string }>
  remove: (nativePath: string, permanent?: boolean) => Promise<{ permanent: boolean }>
  move: (nativePath: string, target: string) => Promise<void>
  /** 原子替换：把临时文件重命名覆盖目标文件（同目录/同卷）。 */
  replace?: (nativePath: string, target: string) => Promise<void>
  copy: (nativePath: string, target: string, overwrite?: boolean) => Promise<void>
  open: (nativePath: string) => Promise<void>
  /** 弹出系统目录选择框，返回本机绝对路径；取消时为空字符串。 */
  chooseDirectory: () => Promise<string>
  /** 把本机文件直接拖到资源管理器等系统窗口。 */
  startDrag: (nativePaths: string[]) => Promise<{ ok: boolean; error?: string; released?: boolean }>
  reveal: (nativePath: string) => void
  listNetwork: () => Promise<{ path: string; label: string }[]>
  addNetwork: (networkPath: string, label: string) => Promise<{ path: string; label: string }[]>
  removeNetwork: (networkPath: string) => Promise<{ path: string; label: string }[]>
}

export interface DragonVideoPipEntry {
  name: string
  path: string
  size?: number
  modified?: string
}

export interface DragonVideoPipSubtitle {
  url: string
  type: 'vtt' | 'srt' | 'ass'
  label: string
}

export interface DragonVideoPipPayload {
  entry: DragonVideoPipEntry
  /** 同目录视频列表，供画中画浮窗内使用上一曲/下一曲。 */
  entries?: DragonVideoPipEntry[]
  subtitles?: DragonVideoPipSubtitle[]
  currentTime: number
  paused: boolean
  ended?: boolean
  playbackRate?: number
  volume?: number
  muted?: boolean
  loop?: boolean
}

export interface DragonVideoPipState {
  currentTime: number
  paused: boolean
  ended: boolean
  playbackRate: number
  volume: number
  muted: boolean
}

export interface DragonAuxWindowOptions {
  /** 主窗口自定义的窗口标识，同一 id 重复打开会复用已有窗口。 */
  id: string
  /** 附加到 dragon://ui/?... 的查询参数（不要在页面里依赖任意路径）。 */
  query?: Record<string, string | number | boolean>
  /** 初始载荷，子窗口通过 getAuxWindowInfo() 读取，之后可用 updateAuxWindow 推送。 */
  data?: unknown
  title?: string
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  resizable?: boolean
  frame?: boolean
  alwaysOnTop?: boolean
  minimizable?: boolean
  maximizable?: boolean
  /** 是否允许页面通过 HTML5 全屏 API 进入系统全屏，默认 true。 */
  fullscreenable?: boolean
  skipTaskbar?: boolean
  backgroundColor?: string
  /** 按窗口 id 记住位置/尺寸/最大化状态（多屏协同用），关闭后下次打开恢复。 */
  rememberBounds?: boolean
}

export interface DragonAuxWindowPatch {
  data?: unknown
  title?: string
  alwaysOnTop?: boolean
}

export interface DragonAuxWindowInfo {
  id: string
  title: string
  data: unknown
}

export interface DragonAuxWindowSummary {
  id: string
  title: string
  alwaysOnTop: boolean
  visible: boolean
  focused: boolean
}

export interface DragonDialogFilter {
  name: string
  extensions: string[]
}

export interface DragonOpenDialogOptions {
  title?: string
  defaultPath?: string
  filters?: DragonDialogFilter[]
  properties?: Array<'openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles' | 'createDirectory'>
}

export interface DragonOpenDialogResult {
  ok: boolean
  canceled?: boolean
  filePaths?: string[]
  error?: string
}

export interface DragonSaveDialogOptions {
  title?: string
  defaultPath?: string
  filters?: DragonDialogFilter[]
}

export interface DragonSaveDialogResult {
  ok: boolean
  canceled?: boolean
  filePath?: string
  error?: string
}

export interface DragonNotifyOptions {
  title: string
  body?: string
  silent?: boolean
}

export interface DragonDesktopBridge {
  isDesktop: true
  /** 桥接 API 版本（2 起带通用辅助窗口与系统能力；3 起多窗口子窗口支持无边框自绘标题栏/位置记忆/子窗口再开窗）。 */
  apiVersion?: number
  /** 客户端 AI 本机工具（apiVersion 4+）：由 8805 推理经页面下发，主进程执行只读诊断等能力。 */
  aiTool?: (
    tool: string,
    args?: Record<string, unknown>,
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>
  /** 远程设备流式预览桥：主进程通过它向渲染进程请求远程文件片段/缩略图。 */
  remoteStream?: {
    onRequest: (
      handler: (request: {
        action: 'meta' | 'read' | 'thumb'
        path: string
        offset?: number
        length?: number
        size?: number
      }) => Promise<Record<string, unknown>>,
    ) => void
  }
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
  getServerUrl?: () => string
  getDefaultServerUrl?: () => string
  saveServerUrl?: (url: string) => Promise<{ ok: boolean; serverUrl?: string; error?: string }>
  /** 读取本机客户端偏好（开机启动、全局快捷键）。 */
  getClientSettings?: () => Promise<DragonClientSettingsState>
  /** 保存本机客户端偏好，返回最新状态。 */
  saveClientSettings?: (patch: DragonClientSettingsPatch) => Promise<DragonClientSettingsState>
  /** 视频画中画浮窗：打开置顶小窗复用主播放器；旧版客户端没有这些方法。 */
  openVideoPip?: (payload: DragonVideoPipPayload) => Promise<{ ok: boolean; error?: string }>
  getVideoPipPayload?: () => Promise<DragonVideoPipPayload | null>
  updateVideoPip?: (payload: DragonVideoPipPayload) => Promise<{ ok: boolean; error?: string }>
  closeVideoPip?: () => Promise<{ ok: boolean; error?: string }>
  onVideoPipPayload?: (callback: (payload: DragonVideoPipPayload) => void) => void
  offVideoPipPayload?: () => void
  onVideoPipClosed?: (callback: () => void) => void
  offVideoPipClosed?: () => void
  /** 画中画浮窗按视频宽高比调整窗口尺寸（保持面积和中心点）。 */
  fitVideoPipWindow?: (
    width: number,
    height: number,
  ) => Promise<{ ok: boolean; skipped?: boolean; unchanged?: boolean; error?: string }>
  /** 画中画浮窗切换系统全屏（由主进程带用户手势触发）。 */
  setVideoPipFullscreen?: (flag: boolean) => Promise<{ ok: boolean; error?: string }>
  /** 通用辅助窗口：主窗口打开/更新/关闭置顶浮窗，子窗口读取载荷并接收更新。 */
  openAuxWindow?: (
    options: DragonAuxWindowOptions,
  ) => Promise<{ ok: boolean; id?: string; reused?: boolean; error?: string }>
  updateAuxWindow?: (
    id: string,
    patch: DragonAuxWindowPatch,
  ) => Promise<{ ok: boolean; error?: string }>
  closeAuxWindow?: (id: string) => Promise<{ ok: boolean; error?: string }>
  focusAuxWindow?: (id: string) => Promise<{ ok: boolean; error?: string }>
  listAuxWindows?: () => Promise<{
    ok: boolean
    windows: DragonAuxWindowSummary[]
    error?: string
  }>
  /** 在辅助窗口内调用，读取自身 id / 标题 / 初始载荷；非辅助窗口返回 null。 */
  getAuxWindowInfo?: () => Promise<DragonAuxWindowInfo | null>
  onAuxWindowData?: (callback: (data: unknown) => void) => void
  offAuxWindowData?: () => void
  /** 主窗口订阅：某个辅助窗口已关闭。 */
  onAuxWindowClosed?: (callback: (info: { id: string }) => void) => void
  offAuxWindowClosed?: () => void
  /** 主窗口置顶（吸顶）开关。 */
  setMainWindowAlwaysOnTop?: (
    flag: boolean,
  ) => Promise<{ ok: boolean; alwaysOnTop?: boolean; error?: string }>
  /** 用系统默认程序打开外部链接（仅 http/https/mailto/tel）。 */
  openExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** 在资源管理器中定位本机文件。 */
  showItemInFolder?: (fullPath: string) => Promise<{ ok: boolean; error?: string }>
  /** 用系统默认程序打开本机文件或目录。 */
  openPath?: (targetPath: string) => Promise<{ ok: boolean; error?: string }>
  /** 系统通知（点击后唤起主窗口）。 */
  notify?: (payload: DragonNotifyOptions) => Promise<{ ok: boolean; error?: string }>
  showOpenDialog?: (options?: DragonOpenDialogOptions) => Promise<DragonOpenDialogResult>
  showSaveDialog?: (options?: DragonSaveDialogOptions) => Promise<DragonSaveDialogResult>
  /** 主窗口自绘标题栏按钮（无边框窗口）。 */
  minimizeWindow?: () => void
  toggleMaximizeWindow?: () => void
  closeWindow?: () => void
  isWindowMaximized?: () => boolean
  /** 本机目录能力；旧版外壳没有该字段。 */
  localFs?: DragonLocalFs
  onWindowState?: (callback: (state: DragonWindowState) => void) => void
  offWindowState?: () => void
  /** 云盘 API 根地址（协议 + 主机 + 端口）。 */
  getApiBaseUrl?: () => string
  /** 配置的云盘站点地址。 */
  getPublicUrl?: () => string
  /** 本机电脑名称（操作系统主机名），用于设备互联默认名称。 */
  getDeviceName?: () => string
  /** 检查客户端界面热更新；结果通过 onUiUpdateResult 回传。 */
  checkUiUpdate?: (manual: boolean) => void
  /** 统一检查客户端本体 release 与界面热更新。 */
  checkUpdates?: (manual: boolean) => void
  /** 客户端更新下载进度。 */
  onUpdateProgress?: (callback: (info: DragonUpdateProgress) => void) => void
  offUpdateProgress?: () => void
  /** 统一检查结果。 */
  onUpdateResult?: (callback: (result: DragonUpdatesResult) => void) => void
  offUpdateResult?: () => void
  /** 下载客户端完整包到系统「下载」目录（便携版，需手动解压替换）。 */
  downloadUpdate?: () => Promise<DragonDownloadUpdateResult>
  /** 取消正在进行的客户端完整包下载。 */
  cancelDownloadUpdate?: () => void
  /** 打开系统「下载」目录。 */
  openDownloadsFolder?: () => Promise<{ ok: boolean; error?: string }>
  /** 列出当前/最近的桌面端下载任务（界面重载后恢复进度）。 */
  listDownloads?: () => Promise<DragonDesktopDownloadTask[]>
  /** 订阅桌面端主窗口下载进度。 */
  onDownloadTask?: (callback: (task: DragonDesktopDownloadTask) => void) => void
  offDownloadTask?: () => void
  /** 取消一个进行中的桌面端下载。 */
  cancelDownload?: (id: string) => void
  /** 用系统默认程序打开已下载完成的文件。 */
  openDownload?: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 在资源管理器中定位已下载完成的文件。 */
  showDownloadInFolder?: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 拷贝到系统剪贴板的进度事件。 */
  onCopyFilesProgress?: (callback: (info: DragonClipboardProgress) => void) => void
  offCopyFilesProgress?: () => void
  /** 取消正在进行的系统剪贴板拷贝。 */
  cancelCopyFiles?: () => void
  /** 系统剪贴板粘贴（上传）的进度事件。 */
  onPasteFilesProgress?: (callback: (info: DragonClipboardProgress) => void) => void
  offPasteFilesProgress?: () => void
  /** 取消正在进行的系统剪贴板粘贴。 */
  cancelPasteFiles?: () => void
  /** 打开当前 DragonClient 安装目录（存放 DragonClient.exe 的目录）。 */
  openInstallFolder?: () => Promise<{ ok: boolean; error?: string }>
  /** 退出桌面客户端（即使最小化到托盘）。 */
  quitApp?: () => void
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
  /** 把云盘文件下载到本地缓存并发起原生拖拽（拖到资源管理器/桌面）。 */
  dragOut?: (
    entries: DragonDesktopEntry[],
    token: string,
    apiBase: string,
  ) => Promise<DragonDragOutResult>
  /** 取消正在准备（下载）的拖出文件。 */
  cancelDragOut?: () => Promise<{ ok: boolean }>
  /** 文件准备完成后，在鼠标仍按住时发起 Windows 原生拖拽。 */
  startDragOut?: () => Promise<DragonDragOutResult>
  /** 按本地缓存路径反查拖出会话中的云盘条目。 */
  resolveDragOut?: (paths: string[]) => Promise<DragonDragOutResolveResult>
  /** 从拖入的 File 对象读取本地绝对路径（Electron webUtils）。 */
  pathsForFiles?: (files: File[] | FileList) => string[]
  onDragOutProgress?: (callback: (info: DragonDragOutProgress) => void) => void
  offDragOutProgress?: () => void
}

export interface AndroidBridge {
  openSettings: () => void
  /** 系统状态栏高度（dp），用于让 toast/通知避让状态栏。 */
  getStatusBarHeight?: () => number
  getServerUrl?: () => string
  getDefaultServerUrl?: () => string
  /** 同步调用，返回 JSON 字符串 {"ok":true,"serverUrl":"..."} 或 {"ok":false,"error":"..."} */
  saveServerUrl?: (url: string) => string
  /** 视频手势：窗口背光亮度，0.01~1。 */
  setBrightness?: (value: number) => void
  resetBrightness?: () => void
  /** 当前系统亮度（0.01~1）。 */
  getBrightness?: () => number
  /** 'landscape' | 'portrait' | 'auto' */
  setOrientation?: (mode: string) => void
  /** 本机文件服务：http://127.0.0.1:<port>/t/<token>，不可用时为空字符串。 */
  getLocalServerUrl?: () => string
  /** 手机名称（系统设备名，取不到时回退机型）。 */
  getDeviceName?: () => string
  /** 云盘 API 根地址（协议 + 主机 + 端口）。 */
  getApiBaseUrl?: () => string
  /** 配置的云盘站点地址。 */
  getPublicUrl?: () => string
  /** 登录后把 JWT 同步成云盘域名的 Cookie（跨站媒体请求用）。 */
  syncAuthToken?: (token: string) => void
  clearAuthToken?: () => void
  /** 检查客户端界面热更新；结果回调 window.__dragonUiUpdateResult。 */
  checkUiUpdate?: (manual: boolean) => void
  /** 统一检查客户端 APK 与界面热更新；结果回调 window.__dragonUpdateResult。 */
  checkUpdates?: (manual: boolean) => void
  /** 当前活动界面版本与 APK 基线版本（JSON 字符串）。 */
  getUiVersion?: () => string
  hasStorageAccess?: () => boolean
  requestStorageAccess?: () => void
  openLocalFile?: (absolutePath: string) => void
  shareLocalFile?: (absolutePath: string) => void
  /** 后台保活：状态 JSON（running/idleTimeoutMs/batteryIgnored/notificationGranted/storageGranted）。 */
  getKeepAliveState?: () => string
  startKeepAlive?: () => boolean
  /** 以指定空闲超时（毫秒）开启或更新后台保活。 */
  startKeepAliveWithTimeout?: (timeoutMs: number) => boolean
  stopKeepAlive?: () => void
  /** 远程访问/传输发生时上报，重置保活空闲计时。 */
  p2pActivity?: () => void
  /** AI 回合运行期间开启/关闭临时后台保活（前台服务 + 唤醒锁）。 */
  setAiTaskActive?: (active: boolean) => boolean
  /** 消息守护：登录后常驻后台连接，接收息屏时的消息与提问。 */
  setInboxGuardActive?: (active: boolean) => boolean
  isInboxGuardActive?: () => boolean
  /** 页面把 P2P 状态变化写入保活诊断日志。 */
  keepAliveEvent?: (name: string, detail: string) => void
  hasNotificationPermission?: () => boolean
  requestNotificationPermission?: () => boolean
  openNotificationSettings?: () => void
  openAppDetailsSettings?: () => void
  /** 是否已忽略电池优化。 */
  ignoresBatteryOptimizations?: () => boolean
  requestIgnoreBatteryOptimizations?: () => boolean
  /** 下载云盘 APK 到 Download 目录并打开安装器；进度回调 window.__dragonApkProgress。 */
  downloadAndInstallApk?: (url: string, fileName: string) => boolean
  /** 下载云盘直链文件到系统 Download 目录；结果回调 window.__dragonDownloadResult。 */
  saveUrlToDownloads?: (
    requestId: string,
    url: string,
    fileName: string,
    mime: string,
  ) => boolean
  /** 远程/隧道文件下载：由前端分块传入 base64 数据，原生端写入 Download 目录。 */
  beginBlobDownload?: (requestId: string, fileName: string, mime: string) => boolean
  /** 断点续传下载：开始/恢复分片文件，返回已写入的字节数（失败 -1）。 */
  beginBlobDownloadResumable?: (requestId: string, fileName: string, mime: string) => number
  appendBlobDownload?: (requestId: string, base64: string) => boolean
  finishBlobDownload?: (requestId: string) => boolean
  cancelBlobDownload?: (requestId: string) => void
  /** 暂停下载：保留已下载分片供重试续传。 */
  pauseBlobDownload?: (requestId: string) => void
  /** 下载进行中更新系统通知（Android 13+ 需要通知权限）；cancellable 为 true 时带「取消」按钮。 */
  showDownloadNotification?: (
    requestId: string,
    fileName: string,
    percent: number,
    cancellable?: boolean,
  ) => void
  /** 移除下载通知（取消/中止时调用）。 */
  cancelDownloadNotification?: (requestId: string) => void
  /** 取消 Android 原生直链下载（云盘文件）。 */
  cancelUrlDownload?: (requestId: string) => void
  /** 下载结束通知：成功显示保存位置，失败/取消显示原因。 */
  finishDownloadNotification?: (
    requestId: string,
    fileName: string,
    ok: boolean,
    detail: string,
  ) => void
  /** 上传进行中更新系统通知（进度条），cancellable 时带「取消」按钮。 */
  showUploadNotification?: (
    requestId: string,
    fileName: string,
    percent: number,
    cancellable?: boolean,
  ) => void
  /** 移除上传通知（取消/中止/重新入队时调用）。 */
  cancelUploadNotification?: (requestId: string) => void
  /** 上传结束通知：成功显示结果，失败显示原因；openPath 为点击后打开的应用内目录。 */
  finishUploadNotification?: (
    requestId: string,
    fileName: string,
    ok: boolean,
    detail: string,
    openPath: string,
  ) => void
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
  /** 走系统通知音频流（USAGE_NOTIFICATION）播放提示音；返回 false 时前端回退 Web Audio。 */
  playNotificationSound?: (preset: string, volume: number) => boolean
  /** 消息中心：弹出系统通知（可带通知栏直接回复），点击打开对应会话。 */
  showInboxNotification?: (
    threadId: string,
    title: string,
    body: string,
    kind: string,
    messageId: number,
  ) => boolean
  /** 消息中心：移除指定会话的系统通知。 */
  cancelInboxNotification?: (threadId: string) => void
  /** 日历提醒：系统通知（点击打开日历，附带完成 / 稍后提醒快捷按钮）。 */
  showCalendarReminderNotification?: (
    threadId: string,
    title: string,
    body: string,
    itemId: number,
    isTodo: boolean,
  ) => boolean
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
    /** Android 回到前台/权限弹窗结束后触发，用于刷新权限状态并快速恢复通道。 */
    __dragonAndroidResume?: () => void
    /** 后台保活服务被原生端停止（如空闲超时）时通知页面。 */
    __dragonKeepAliveChanged?: (reason: string) => void
    /** 原生保活服务定时触发 P2P 心跳/重连。 */
    __dragonP2pTick?: () => void
    /** 原生保活 / AI 任务服务定时触发 AI WebSocket 心跳与重连。 */
    __dragonAgentTick?: () => void
    /** Android 网络切换回调，触发 P2P 探测或重连。 */
    __dragonP2pNetworkChanged?: () => void
    /** 界面热更新检查结果。 */
    __dragonUiUpdateResult?: (status: 'updated' | 'latest' | 'error', manual: boolean) => void
    /** Android 客户端更新下载进度（0~100）。 */
    __dragonUpdateProgress?: (percent: number) => void
    /** Android 统一更新检查结果（JSON 字符串）。 */
    __dragonUpdateResult?: (json: string, manual: boolean) => void
    /** Android 音乐服务状态回调（JSON）。 */
    __dragonMusicState?: (json: string) => void
    /** Android 进入/退出画中画。 */
    __dragonPipChanged?: (active: boolean) => void
    /** 云盘 APK 下载进度（0~100）。 */
    __dragonApkProgress?: (percent: number) => void
    /** 云盘 APK 下载/安装结果。 */
    __dragonApkResult?: (ok: boolean, message?: string) => void
    /** Android 通用下载进度（0~100）。 */
    __dragonDownloadProgress?: (requestId: string, percent: number) => void
    /** Android 通用下载结果；成功时 message 为保存位置/文件名。 */
    __dragonDownloadResult?: (requestId: string, ok: boolean, message?: string) => void
    /** 通知栏点击取消下载：按 requestId 中止页面中的下载任务。 */
    __dragonDownloadCancel?: (requestId: string) => void
    /** 通知栏点击取消上传：按 requestId 中止页面中的上传任务。 */
    __dragonUploadCancel?: (requestId: string) => void
    /** Android 通知点击后在文件管理器中打开指定虚拟路径。 */
    __dragonOpenPath?: (path: string) => void
    /** Android 消息通知点击后打开消息中心并定位到指定会话。 */
    __dragonOpenInbox?: (threadId: string) => void
    /** Android 通知栏直接回复：返回是否发送成功。 */
    __dragonInboxReply?: (
      threadId: string,
      messageId: number,
      kind: string,
      text: string,
    ) => Promise<boolean> | boolean
    /** Android 日历提醒通知快捷操作（完成 / 稍后提醒）：返回是否成功。 */
    __dragonCalendarAction?: (
      itemId: number,
      action: string,
    ) => Promise<boolean> | boolean
  }
}
