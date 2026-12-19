import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type InputHTMLAttributes,
  type Key,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  App as AntdApp,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Input,
  Menu,
  Modal,
  Progress,
  Result,
  Select,
  Skeleton,
} from 'antd'
import type { MenuProps } from 'antd'
import {
  AppWindow,
  Archive,
  Bell,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Cloud,
  Copy,
  FolderPlus,
  FolderUp,
  HardDrive,
  LogOut,
  MoreHorizontal,
  Moon,
  PanelLeft,
  Music,
  Smartphone,
  RefreshCw,
  Scissors,
  Settings,
  Share2,
  Sun,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react'
import {
  basename,
  copy,
  dirname,
  download,
  encodePath,
  getQuota,
  joinPath,
  listDirectory,
  mkdir,
  move,
  normalizePath,
  remove,
  searchFiles,
  webdavUrl,
} from '../api/webdav'
import type { Entry } from '../api/types'
import type { DragonDesktopCopyResult, DragonDesktopPasteResult } from '../types/desktop'
import {
  compressEntries,
  extractArchive,
  stripArchiveExtension,
  type ArchiveFormat,
} from '../api/archive'
import {
  CLOUD_SOURCE_PATH,
  DEVICE_ROOT,
  chooseLocalDirectory,
  deviceOpen,
  fromNativePath,
  hasStorageAccess,
  isAndroidDevice,
  isDesktopLocalDevice,
  isDevicePath,
  isLocalDevice,
  isNetworkLocalPath,
  localVirtualPathFromInput,
  requestStorageAccess,
  toNativePath,
} from '../api/device'
import {
  REMOTE_ROOT,
  ensureRemoteBlobUrl,
  isRemotePath,
  loadRemotePeers,
  parseRemotePath,
} from '../api/remote'
import { initRemoteStream } from '../api/remoteStream'
import { transferEntry } from '../api/transfer'
import { fetchProfile } from '../api/account'
import { useAuthStore } from '../stores/auth'
import { useClipboardStore, type ClipboardMode } from '../stores/clipboard'
import { useFilesStore, type SortKey, type ViewMode } from '../stores/files'
import { useMusicStore } from '../music/store'
import { resolveFileOpenMode, useUiStore } from '../stores/ui'
import { useUploadStore } from '../stores/uploads'
import { useIsMobile } from '../hooks/useIsMobile'
import { useDirectoryListing } from '../hooks/useDirectoryListing'
import { invalidateAllDirs, invalidateDirs } from '../cache/dirInvalidation'
import { can } from '../utils/permissions'
import { formatBytes, formatDate, typeLabel } from '../utils/format'
import { createSpeedMeter, type SpeedMeter } from '../utils/speed'
import { isSameOrInside, uniquePath } from '../utils/paths'
import {
  cancelCopyToSystemClipboard,
  cancelImportFromSystemClipboard,
  copyToSystemClipboard,
  importFromSystemClipboard,
  isDesktop,
  isDesktopDragOutAvailable,
  resolveDragOutPaths,
  startDragOut,
  startDragOutSession,
  subscribeDragOutProgress,
} from '../utils/desktop'
import {
  extensionOf,
  forgetOpenWith,
  isDesktopOpenWithAvailable,
  openWithExternal,
  preferredAppFor,
  subscribeOpenWithProgress,
  useOpenWithApps,
} from '../utils/openWith'
import { downloadEntry } from '../cache/fileCache'
import { p2pClient } from '../p2p/client'
import type { Conversation } from '../chat/types'
import { isLightboxMedia, isVideoPreview, previewKind } from '../utils/preview'
import { isTouchContextMenu } from '../utils/touch'
import {
  canOpenMultiWindow,
  isFolderChildWindow,
  openChatInNewWindow,
  openFolderInNewWindow,
  setChildWindowTitle,
} from '../utils/childWindows'
import { onWindowMessage, postWindowMessage } from '../utils/windowBus'
import { FileActions } from '../components/files/FileActions'
import { buildFileMenu, type OpenWithChoice } from '../components/files/fileMenu'
import { buildSelectionMenu } from '../components/files/selectionMenu'
import { PhotoWall } from '../components/files/PhotoWall'
import { VirtualFileGrid } from '../components/files/VirtualFileGrid'
import { LocalRootPanel } from '../components/files/LocalRootPanel'
import { DesktopFileList } from '../components/files/DesktopFileList'
import { MobileFileList } from '../components/files/MobileFileList'
import { MobileFileGrid } from '../components/files/MobileFileGrid'
import { DirectoryTree } from '../components/layout/DirectoryTree'
import { PathBar } from '../components/layout/PathBar'
import { MobileMoreSheet } from '../components/layout/MobileMoreSheet'
import { MobileViewNav } from '../components/layout/MobileViewNav'
import { FILE_VIEW_ORDER, VIEW_META } from '../components/layout/viewMeta'
import ChatApp from '../chat/ChatApp'
import InboxApp from '../inbox/InboxApp'
import { openInboxThread, useInboxStore } from '../inbox/store'
import SidebarHandle from '../components/SidebarHandle'
import type { SettingsSection } from '../components/settings/SettingsDrawer'
import { UploadPanel } from '../components/upload/UploadPanel'
import { DesktopDownloadPanel } from '../components/upload/DesktopDownloadPanel'
import { RemoteDownloadPanel } from '../components/upload/RemoteDownloadPanel'
import {
  BackgroundTaskPanel,
  type BackgroundTask,
} from '../components/files/BackgroundTaskPanel'

const SettingsDrawer = lazy(() => import('../components/settings/SettingsDrawer'))

const MediaLightbox = lazy(() =>
  import('../components/preview/MediaLightbox').then((module) => ({
    default: module.MediaLightbox,
  })),
)
const DocumentViewer = lazy(() =>
  import('../components/preview/DocumentViewer').then((module) => ({
    default: module.DocumentViewer,
  })),
)
const TextEditor = lazy(() =>
  import('../components/preview/TextEditor').then((module) => ({
    default: module.TextEditor,
  })),
)
const VideoViewer = lazy(() =>
  import('../components/preview/VideoViewer').then((module) => ({
    default: module.VideoViewer,
  })),
)
const ShareDialog = lazy(() =>
  import('../components/files/ShareDialog').then((module) => ({
    default: module.ShareDialog,
  })),
)
const DestinationModal = lazy(() =>
  import('../components/files/DestinationModal').then((module) => ({
    default: module.DestinationModal,
  })),
)

const directoryInputProps = {
  webkitdirectory: '',
  directory: '',
} as unknown as InputHTMLAttributes<HTMLInputElement>

type PointEvent = {
  clientX: number
  clientY: number
  preventDefault?: () => void
}

function parseView(value: string | null): ViewMode | null {
  return value === 'list'
    || value === 'grid'
    || value === 'photos'
    || value === 'chat'
    || value === 'inbox'
    ? value
    : null
}

function pathView(): ViewMode | null {
  const pathname = window.location.pathname.toLowerCase()
  if (pathname === '/list' || pathname.startsWith('/list/')) return 'list'
  if (pathname === '/albums' || pathname.startsWith('/albums/')) return 'photos'
  if (pathname === '/file' || pathname.startsWith('/file/')) return 'grid'
  if (pathname === '/chat' || pathname.startsWith('/chat/')) return 'chat'
  if (pathname === '/inbox' || pathname.startsWith('/inbox/')) return 'inbox'
  return null
}

function clampMenu(x: number, y: number, width: number, height: number) {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
  }
}

/**
 * 浮动右键菜单：按实际渲染尺寸把菜单钳制在视口内。
 * 菜单项会异步增减（例如“打开方式”加载完才出现），用 ResizeObserver 持续纠正，
 * 避免靠近屏幕底部/右侧时被裁掉。
 */
function FloatingMenu({
  x,
  y,
  onMouseDown,
  children,
}: {
  x: number
  y: number
  onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => {
      const width = element.offsetWidth
      const height = element.offsetHeight
      setSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const margin = 8
  const left =
    size.width > 0
      ? Math.max(margin, Math.min(x, window.innerWidth - size.width - margin))
      : x
  const top =
    size.height > 0
      ? Math.max(margin, Math.min(y, window.innerHeight - size.height - margin))
      : y

  return (
    <div
      ref={ref}
      className="dragon-context-menu"
      style={{ left, top }}
      onMouseDown={onMouseDown}
    >
      {children}
    </div>
  )
}

// 判断路径所属后端：云盘 / 本机存储 / 远程设备，跨后端复制与移动走传输流程。
function backendKind(path: string): 'cloud' | 'device' | 'remote' {
  if (isRemotePath(path)) return 'remote'
  if (isDevicePath(path)) return 'device'
  return 'cloud'
}

function targetBackendLabel(path: string): string {
  const kind = backendKind(path)
  if (kind === 'remote') return i18n.t('远程设备')
  if (kind === 'device') return isAndroidDevice() ? i18n.t('手机') : i18n.t('此电脑')
  return i18n.t('云盘')
}

// 云盘根、本机根都回到「位置」首页；SD 卡根回到本机存储。
function parentPath(path: string): string {
  // 本机根、云盘根、远程设备根都停留在自身；SD 卡根回到本机根。
  if (path === '/' || path === DEVICE_ROOT || path === REMOTE_ROOT) return path
  if (/^\/_sdcard\/[^/]+$/.test(path)) return DEVICE_ROOT
  return dirname(path)
}

// 把远程共享根路径 + 授权前缀 + 相对路径拼成目标设备上的原生路径。
function joinTargetNativePath(root: string, prefix: string, rel: string): string {
  const sep = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : '/'
  const cleanRoot = root === sep ? sep : root.replace(/[\\/]+$/, '')
  const rest = [prefix, rel]
    .filter(Boolean)
    .join('/')
    .replace(/^\/+|\/+$/g, '')
  if (!rest) return root
  const nativeRest = rest.split('/').filter(Boolean).join(sep)
  return cleanRoot === sep ? `${sep}${nativeRest}` : `${cleanRoot}${sep}${nativeRest}`
}

export default function FilesView() {
  const params = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const queryClient = useQueryClient()
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const isMobile = useIsMobile()

  const currentPath = normalizePath(params['*'] || '')
  const previewName = searchParams.get('preview')
  const embed = searchParams.get('embed') === '1'

  // 桌面端与移动端分别记住各自偏好的文件布局。
  const desktopView = useFilesStore((state) => state.viewMode)
  const mobileView = useFilesStore((state) => state.mobileViewMode)
  const storedView = isMobile ? mobileView : desktopView
  const storeSetView = useFilesStore((state) => state.setViewMode)
  const treeVisible = useFilesStore((state) => state.treeVisible)
  const toggleTreeVisible = useFilesStore((state) => state.toggleTreeVisible)
  const sortKey = useFilesStore((state) => state.sortKey)
  const sortAsc = useFilesStore((state) => state.sortAsc)
  const setSortKey = useFilesStore((state) => state.setSortKey)
  const toggleSortAsc = useFilesStore((state) => state.toggleSortAsc)
  const addFiles = useUploadStore((state) => state.addFiles)
  const clipboardEntries = useClipboardStore((state) => state.entries)
  const clipboardMode = useClipboardStore((state) => state.mode)
  const setClipboard = useClipboardStore((state) => state.setClipboard)
  const clearClipboard = useClipboardStore((state) => state.clear)
  const username = useAuthStore((state) => state.username)
  const inboxUnread = useInboxStore((state) => state.unreadCount)
  const inboxThreads = useInboxStore((state) => state.threads)
  const logout = useAuthStore((state) => state.logout)
  const token = useAuthStore((state) => state.token)
  const loggedIn = Boolean(token)
  const theme = useUiStore((state) => state.theme)
  const toggleTheme = useUiStore((state) => state.toggleTheme)
  const fileOpenMode = useUiStore((state) => state.fileOpenMode)
  const showHiddenFiles = useUiStore((state) => state.showHiddenFiles)

  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: loggedIn && Boolean(username),
  })
  // null 表示资料尚未加载完成，避免在返回前误把聊天路由重置掉。
  const chatAccess: boolean | null = !loggedIn
    ? false
    : profileQuery.isError
      ? false
      : profileQuery.data
        ? profileQuery.data.ai_chat_enabled === true
        : null
  const canShowChat = chatAccess === true
  const chatBlocked = chatAccess === false

  const [routeMode, setRouteMode] = useState<ViewMode | null>(() => pathView())
  const requestedView = routeMode ?? parseView(searchParams.get('view')) ?? storedView
  // 未登录或管理员未开启该用户的 AI 对话时，没有 AI 对话入口；停留在聊天视图则退回列表/网格。
  // 消息中心同样需要登录。
  const viewBlocked =
    (chatBlocked && requestedView === 'chat')
    || (!loggedIn && requestedView === 'inbox')
  const viewMode: ViewMode = viewBlocked && (requestedView === 'chat' || requestedView === 'inbox')
    ? (isMobile ? 'grid' : 'list')
    : requestedView
  useEffect(() => {
    if (!viewBlocked || (requestedView !== 'chat' && requestedView !== 'inbox')) return
    // 同步掉持久化的 chat/inbox，避免下次登录/刷新后直接落到不可用视图。
    const fallback = isMobile ? 'grid' : 'list'
    storeSetView(fallback, isMobile ? 'mobile' : 'desktop')
    setRouteMode(fallback)
  }, [viewBlocked, requestedView, storeSetView, isMobile])

  // 聊天视图/消息中心首次打开后保持挂载，切到其他视图只是隐藏：
  // 避免每次进入都重新订阅、拉取历史，消息和滚动位置也能保留。
  const [chatMounted, setChatMounted] = useState(viewMode === 'chat')
  useEffect(() => {
    if (viewMode === 'chat') setChatMounted(true)
  }, [viewMode])
  const [inboxMounted, setInboxMounted] = useState(viewMode === 'inbox')
  useEffect(() => {
    if (viewMode === 'inbox') setInboxMounted(true)
  }, [viewMode])

  useEffect(() => {
    const onPopState = () => setRouteMode(pathView())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // 从系统设置授权「所有文件访问权限」返回后，重新拉取目录。
  useEffect(() => {
    const onStorageChanged = () => {
      invalidateAllDirs()
    }
    window.__dragonStorageChanged = onStorageChanged
    return () => {
      if (window.__dragonStorageChanged === onStorageChanged) {
        delete window.__dragonStorageChanged
      }
    }
  }, [queryClient])

  const [selectedRowKeys, setSelectedRowKeys] = useState<Key[]>([])
  const [folderOpen, setFolderOpen] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [renameEntry, setRenameEntry] = useState<Entry | null>(null)
  const [renameName, setRenameName] = useState('')
  const [extractEntry, setExtractEntry] = useState<Entry | null>(null)
  const [extractName, setExtractName] = useState('')
  const [extractPassword, setExtractPassword] = useState('')
  const [compressTargets, setCompressTargets] = useState<Entry[] | null>(null)
  const [compressName, setCompressName] = useState('')
  const [compressFormat, setCompressFormat] = useState<ArchiveFormat>('zip')
  const [compressPassword, setCompressPassword] = useState('')
  const [detailEntry, setDetailEntry] = useState<Entry | null>(null)
  const [previewEntry, setPreviewEntry] = useState<Entry | null>(null)
  const [editEntry, setEditEntry] = useState<Entry | null>(null)
  const [viewerPipActive, setViewerPipActive] = useState(false)
  const [shareEntry, setShareEntry] = useState<Entry | null>(null)
  const [apkTask, setApkTask] = useState<{ name: string; percent: number } | null>(null)
  const [activeEntry, setActiveEntry] = useState<Entry | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    entry: Entry
    entries: Entry[]
    x: number
    y: number
  } | null>(null)
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null)
  const [openWithTask, setOpenWithTask] = useState<{ name: string; percent: number } | null>(null)
  const [dragOutTask, setDragOutTask] = useState<{ name: string; percent: number } | null>(null)
  const nativeDragRef = useRef(false)
  const dragOutSessionRef = useRef(0)
  const selectionAnchorRef = useRef<string | null>(null)
  const [gridColumns, setGridColumns] = useState(1)
  const contextOpenWith = useOpenWithApps(
    contextMenu && contextMenu.entries.length === 1
      ? extensionOf(contextMenu.entry.name)
      : null,
    Boolean(contextMenu) && contextMenu?.entries.length === 1 && isDesktopOpenWithAvailable(),
  )
  const [destination, setDestination] = useState<{
    entries: Entry[]
    mode: 'move' | 'copy'
  } | null>(null)
  const [searchInput, setSearchInput] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [activeSearch, setActiveSearch] = useState<{ term: string; path: string } | null>(null)
  // 聊天视图下顶栏搜索当前会话消息，由 ChatApp/MessageThread 回传命中数量与当前位置。
  const chatSearchApiRef = useRef<{ prev: () => void; next: () => void } | null>(null)
  const [chatSearchInfo, setChatSearchInfo] = useState<{ count: number; index: number }>({
    count: 0,
    index: -1,
  })
  const chatMode = viewMode === 'chat'
  const inboxMode = viewMode === 'inbox'
  const moduleView = chatMode || inboxMode
  const [busy, setBusy] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [treeOverlayOpen, setTreeOverlayOpen] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)
  const appRootRef = useRef<HTMLDivElement>(null)

  // 切回桌面宽度时收起底部面板，避免再次变窄时意外弹开。
  useEffect(() => {
    if (!isMobile) setMobileMoreOpen(false)
  }, [isMobile])

  // 移动端网格文件视图：从屏幕左边缘向右滑动打开目录树侧栏（抽屉）。
  useEffect(() => {
    const root = appRootRef.current
    if (!root || !isMobile || viewMode === 'chat' || viewMode === 'inbox' || treeOverlayOpen) return
    const EDGE_ZONE = 48
    const OPEN_DISTANCE = 56
    let tracking = false
    let startX = 0
    let startY = 0
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        tracking = false
        return
      }
      const touch = event.touches[0]
      if (touch.clientX > EDGE_ZONE) {
        tracking = false
        return
      }
      tracking = true
      startX = touch.clientX
      startY = touch.clientY
    }
    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (dx >= OPEN_DISTANCE && dx > Math.abs(dy) * 1.5) {
        tracking = false
        setTreeOverlayOpen(true)
        return
      }
      // 明显纵向滚动或反向移动时放弃本次手势，避免误触。
      if (Math.abs(dy) > 40 || dx < -12) {
        tracking = false
      }
    }
    const stopTracking = () => {
      tracking = false
    }
    root.addEventListener('touchstart', onTouchStart, { passive: true })
    root.addEventListener('touchmove', onTouchMove, { passive: true })
    root.addEventListener('touchend', stopTracking, { passive: true })
    root.addEventListener('touchcancel', stopTracking, { passive: true })
    return () => {
      root.removeEventListener('touchstart', onTouchStart)
      root.removeEventListener('touchmove', onTouchMove)
      root.removeEventListener('touchend', stopTracking)
      root.removeEventListener('touchcancel', stopTracking)
    }
  }, [isMobile, viewMode, treeOverlayOpen])
  const [embedBarVisible, setEmbedBarVisible] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('profile')
  const settingsBackRef = useRef<(() => boolean) | null>(null)
  const [sitePrefill, setSitePrefill] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const pastingRef = useRef(false)
  const skipAuthRedirectRef = useRef(false)
  const backgroundTaskSeqRef = useRef(0)
  const backgroundCancelersRef = useRef(new Map<string, () => void>())
  const backgroundSpeedMetersRef = useRef(new Map<string, SpeedMeter>())
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([])
  const createBackgroundTask = (title: string, name = '', percent = 5): string => {
    backgroundTaskSeqRef.current += 1
    const id = `bg-${Date.now()}-${backgroundTaskSeqRef.current}`
    setBackgroundTasks((tasks) => [...tasks, { id, title, name, percent }])
    return id
  }
  const updateBackgroundTask = (id: string, patch: Partial<BackgroundTask>) => {
    let next = patch
    if (
      typeof patch.loaded === 'number'
      && typeof patch.total === 'number'
      && patch.total > 0
    ) {
      let meter = backgroundSpeedMetersRef.current.get(id)
      if (!meter) {
        meter = createSpeedMeter()
        backgroundSpeedMetersRef.current.set(id, meter)
      }
      next = { ...patch, speed: meter.update(patch.loaded) }
    }
    setBackgroundTasks((tasks) =>
      tasks.map((task) => (task.id === id ? { ...task, ...next } : task)),
    )
  }
  const removeBackgroundTask = (id: string) => {
    backgroundCancelersRef.current.delete(id)
    backgroundSpeedMetersRef.current.delete(id)
    setBackgroundTasks((tasks) => tasks.filter((task) => task.id !== id))
  }
  const cancelBackgroundTask = (id: string) => {
    backgroundCancelersRef.current.get(id)?.()
  }
  const [clipboardPanelOpen, setClipboardPanelOpen] = useState(false)

  const deviceMode = isDevicePath(currentPath)
  const remoteMode = isRemotePath(currentPath)
  const remoteDeviceId = remoteMode ? parseRemotePath(currentPath)?.deviceId || '' : ''
  // 本机目录在目标电脑上的真实路径（如 D:\IMPORTANT\结构设计），供 AI 会话作为当前目录。
  const localClientDir = useMemo(() => {
    if (!deviceMode) return null
    try {
      return toNativePath(currentPath)
    } catch {
      return null
    }
  }, [currentPath, deviceMode])
  // 远程共享目录在目标设备上的真实路径（同账号自有设备共享根可知）。
  const [remoteClientDir, setRemoteClientDir] = useState<string | null>(null)
  useEffect(() => {
    if (!remoteMode) {
      setRemoteClientDir(null)
      return
    }
    const parsed = parseRemotePath(currentPath)
    if (!parsed?.deviceId || !parsed.accessId) {
      setRemoteClientDir(null)
      return
    }
    let cancelled = false
    void loadRemotePeers()
      .then((devices) => {
        if (cancelled) return
        const device = devices.find((item) => item.id === parsed.deviceId)
        const access = (device?.access || []).find((item) => item.id === parsed.accessId)
        if (!access?.root_path) {
          setRemoteClientDir(null)
          return
        }
        setRemoteClientDir(
          joinTargetNativePath(access.root_path, access.prefix || '', parsed.rel || ''),
        )
      })
      .catch(() => {
        if (!cancelled) setRemoteClientDir(null)
      })
    return () => {
      cancelled = true
    }
  }, [currentPath, remoteMode])
  const setSourcePath = useFilesStore((state) => state.setSourcePath)

  // 记住每个来源最后浏览的目录，切换来源时回到原路径。
  useEffect(() => {
    if (remoteMode) return
    setSourcePath(deviceMode ? 'device' : 'cloud', currentPath)
  }, [currentPath, deviceMode, remoteMode, setSourcePath])

  useEffect(
    () =>
      subscribeOpenWithProgress(({ percent }) => {
        const value = Math.max(0, Math.min(99, Number(percent) || 0))
        setOpenWithTask((current) => (current ? { ...current, percent: value } : current))
      }),
    [],
  )

  useEffect(
    () =>
      subscribeDragOutProgress((info) => {
        if (info.ready) {
          setDragOutTask(null)
          return
        }
        const value = Math.max(0, Math.min(99, Number(info.percent) || 0))
        setDragOutTask((current) =>
          current ? { ...current, percent: value, name: info.name || current.name } : current,
        )
      }),
    [],
  )

  // 未登录时访问云盘路径（旧链接/深链接）直接去登录页；本机路径不受影响。
  useEffect(() => {
    if (skipAuthRedirectRef.current) return
    if (loggedIn) return
    if (isDevicePath(currentPath)) return
    if (currentPath === '/_login') return
    navigate('/_login', { replace: true })
  }, [currentPath, loggedIn, navigate])

  const { data, isLoading, isError, error, refetch, offline } = useDirectoryListing(currentPath)
  const quotaQuery = useQuery({
    queryKey: ['quota'],
    queryFn: getQuota,
    staleTime: 60_000,
    enabled: !deviceMode && !remoteMode,
  })

  const effectiveSearch =
    activeSearch && activeSearch.path === currentPath ? activeSearch : null
  const searchActive = Boolean(effectiveSearch)
  const searchQuery = useQuery({
    queryKey: ['search', effectiveSearch?.path, effectiveSearch?.term],
    queryFn: ({ signal }) => {
      if (!effectiveSearch) throw new Error(i18n.t('搜索条件为空'))
      return searchFiles(effectiveSearch.path, effectiveSearch.term, signal)
    },
    enabled: Boolean(effectiveSearch),
    retry: 0,
    staleTime: 30_000,
  })

  const entries = useMemo(() => {
    const source = searchActive ? (searchQuery.data ?? []) : (data?.entries ?? [])
    let list = searchActive ? [...source].slice(0, 500) : [...source]
    if (!showHiddenFiles) list = list.filter((entry) => !entry.name.startsWith('.'))
    const sign = sortAsc ? 1 : -1
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      if (sortKey === 'size') return (a.size - b.size) * sign
      if (sortKey === 'modified') {
        return (new Date(a.modified).getTime() - new Date(b.modified).getTime()) * sign
      }
      return a.name.localeCompare(b.name, 'zh-CN') * sign
    })
    return list
  }, [currentPath, data?.entries, loggedIn, searchActive, searchQuery.data, showHiddenFiles, sortAsc, sortKey])

  const audioEntries = useMemo(
    () => entries.filter((entry) => entry.type === 'file' && previewKind(entry) === 'audio'),
    [entries],
  )

  const contentLoading = searchActive ? searchQuery.isLoading : isLoading
  const contentError = searchActive ? searchQuery.isError : isError
  const contentErrorMessage = searchActive ? searchQuery.error : error

  // 远程设备不做离线浏览：目录请求失败/断连时直接弹出错误提示。
  useEffect(() => {
    if (!remoteMode || searchActive || !isError) return
    const raw = error instanceof Error ? error.message : String(error || '')
    message.error({
      content: raw || i18n.t('远程设备连接已断开'),
      key: 'remote-dir-error',
    })
  }, [remoteMode, searchActive, isError, error, message])

  // 正在浏览远程设备时互联通道断开，立即弹出提示并刷新目录（不再退回过期缓存）。
  useEffect(() => {
    if (!remoteMode) return
    let last = p2pClient.getState().status
    return p2pClient.subscribe((state) => {
      if (state.status === last) return
      last = state.status
      if (state.status === 'offline' || state.status === 'error') {
        message.error({
          content: state.error || i18n.t('远程设备连接已断开'),
          key: 'remote-dir-error',
        })
        void refetch()
      }
    })
  }, [remoteMode, message, refetch])

  const contentRefetch = () => {
    if (searchActive) {
      void searchQuery.refetch()
    } else {
      void refetch()
    }
  }

  // 移动端下拉刷新：等目录/搜索结果和配额都刷新完再收起指示器。
  const pullToRefresh = useCallback(
    () =>
      Promise.all([
        searchActive ? searchQuery.refetch() : refetch(),
        queryClient.invalidateQueries({ queryKey: ['quota'] }),
      ]),
    [searchActive, searchQuery, refetch, queryClient],
  )

  const updateQuery = useCallback(
    (mutate: (next: URLSearchParams) => void) => {
      const next = new URLSearchParams(searchParams)
      mutate(next)
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const changeView = (mode: ViewMode) => {
    if (mode === 'chat' && !canShowChat) return
    if (mode === 'inbox' && !loggedIn) return
    if (mode !== viewMode) {
      // 搜索词在文件搜索与聊天关键词搜索之间含义不同，切换视图时清空。
      setSearchInput('')
      setSearchOpen(false)
      setActiveSearch(null)
      setChatSearchInfo({ count: 0, index: -1 })
    }
    storeSetView(mode, isMobile ? 'mobile' : 'desktop')
    setSelectMode(false)
    setTreeOverlayOpen(false)
    const currentRoute = pathView()
    // 安卓端不改 pathname，pathView() 始终为 null；一旦通过聊天进入过路由模式，
    // routeMode 会一直优先于 ?view=，所以安卓端每次切换都必须同步 routeMode。
    if (mode === 'chat' || mode === 'inbox' || currentRoute !== null || routeMode !== null || isAndroidDevice()) {
      setRouteMode(mode)
      // 安卓客户端由 Capacitor 本地服务在 https://localhost 根路径提供界面：
      // 一旦把 pathname 改成 /chat/ 等子路径，页面刷新（如界面热更新后 reload）
      // 会请求不存在的本地路径并落到真实网络，报 ERR_CONNECTION_REFUSED。
      // 安卓端只在内存/持久化状态里切换视图，不改 pathname。
      if (!isAndroidDevice()) {
        const prefixes: Record<ViewMode, string> = {
          list: '/list/',
          grid: '/file/',
          photos: '/albums/',
          chat: '/chat/',
          inbox: '/inbox/',
        }
        window.history.pushState(null, '', `${prefixes[mode]}${window.location.hash || '#/'}`)
      }
      return
    }
    // 旧 /files/ 入口保留 query 方式，避免破坏旧链接和测试。
    updateQuery((next) => next.set('view', mode))
  }

  // 消息通知点击 / 原生层跳转：切换到消息中心视图。
  useEffect(() => {
    const onOpenInbox = () => {
      changeView('inbox')
    }
    const onOpenCalendar = () => {
      changeView('inbox')
    }
    window.addEventListener('dragon:open-inbox', onOpenInbox)
    window.addEventListener('dragon:open-calendar', onOpenCalendar)
    if (useInboxStore.getState().pendingOpen) {
      useInboxStore.getState().consumePendingOpen()
      changeView('inbox')
    }
    return () => {
      window.removeEventListener('dragon:open-inbox', onOpenInbox)
      window.removeEventListener('dragon:open-calendar', onOpenCalendar)
    }
  }, [changeView])

  // 桌面端 Ctrl + 滚轮循环切换文件视图（列表 / 网格 / 照片墙），并阻止页面缩放。
  useEffect(() => {
    const root = appRootRef.current
    if (!root || isMobile) return
    let accumulated = 0
    let lastSwitch = 0
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || viewMode === 'chat' || viewMode === 'inbox') return
      const target = event.target
      if (
        target instanceof Element
        && target.closest('.dragon-chat, input, textarea, [contenteditable="true"]')
      ) {
        return
      }
      event.preventDefault()
      if (Math.abs(event.deltaY) < 1) return
      accumulated += event.deltaY
      const now = Date.now()
      if (Math.abs(accumulated) < 40 || now - lastSwitch < 260) return
      const direction = accumulated > 0 ? 1 : -1
      accumulated = 0
      lastSwitch = now
      const index = FILE_VIEW_ORDER.indexOf(viewMode)
      if (index < 0) return
      const next =
        FILE_VIEW_ORDER[
          (index + direction + FILE_VIEW_ORDER.length) % FILE_VIEW_ORDER.length
        ]
      changeView(next)
    }
    root.addEventListener('wheel', onWheel, { passive: false })
    return () => root.removeEventListener('wheel', onWheel)
  }, [isMobile, viewMode, changeView])

  const ensureDeviceAccess = useCallback(
    (path: string): boolean => {
      // Windows 本机磁盘使用当前系统账户权限，不需要安卓的存储授权流程。
      if (!isDevicePath(path) || !isAndroidDevice() || hasStorageAccess()) return true
      modal.confirm({
        title: i18n.t('需要文件访问权限'),
        content: i18n.t(
          '浏览手机内部存储和 SD 卡需要开启「所有文件访问权限」。授权后返回 App 即可继续浏览；系统分区和部分应用目录始终不可访问。',
        ),
        okText: i18n.t('去授权'),
        cancelText: i18n.t('取消'),
        onOk: () => requestStorageAccess(),
      })
      return false
    },
    [modal],
  )

  const goTo = useCallback(
    (path: string) => {
      if (!loggedIn && !isDevicePath(path)) {
        navigate('/_login')
        return
      }
      if (!ensureDeviceAccess(path)) return
      setSelectedRowKeys([])
      selectionAnchorRef.current = null
      setActiveSearch(null)
      setSearchInput('')
      setSearchOpen(false)
      setSelectMode(false)
      setTreeOverlayOpen(false)
      setClipboardPanelOpen(false)
      if (!viewerPipActive) {
        setPreviewEntry(null)
      }
      setActiveEntry(null)
      setContextMenu(null)
      setBlankMenu(null)
      const next = new URLSearchParams(searchParams)
      next.delete('preview')
      const search = next.toString()
      navigate({
        pathname: `/${encodePath(path)}`,
        search: search ? `?${search}` : '',
      })
    },
    [ensureDeviceAccess, loggedIn, navigate, searchParams, viewerPipActive],
  )

  // Android 通知点击后由原生层调用：在文件管理器中打开指定虚拟路径。
  useEffect(() => {
    const openFromNative = (path: string) => {
      if (typeof path !== 'string' || !path.startsWith('/')) return
      goTo(path)
    }
    window.__dragonOpenPath = openFromNative
    return () => {
      if (window.__dragonOpenPath === openFromNative) delete window.__dragonOpenPath
    }
  }, [goTo])

  // 正在浏览远程设备目录时轮询目标设备在线状态：一旦离线立即弹出提示并退回远程设备列表，
  // 避免面包屑和目录内容停留在离线前的过期节点。
  useEffect(() => {
    if (!remoteMode || !remoteDeviceId) return
    let cancelled = false
    let reportedOffline = false
    const check = async () => {
      try {
        const devices = await loadRemotePeers(true)
        if (cancelled) return
        const device = devices.find((item) => item.id === remoteDeviceId)
        const offline = !device || !device.online
        if (offline) {
          if (!reportedOffline) {
            reportedOffline = true
            message.error({
              content: i18n.t('目标设备离线，已退回远程设备列表'),
              key: 'remote-dir-error',
            })
            goTo(REMOTE_ROOT)
          }
        } else {
          reportedOffline = false
        }
      } catch {
        /* 查询失败时等待下次轮询 */
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), 4000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [remoteMode, remoteDeviceId, goTo, message])

  /**
   * 点击“AI 任务已完成”提示：退出全屏/关闭预览与弹窗、收起全屏音乐播放器，
   * 切回聊天视图并定位到目标对话（必要时同步切换浏览目录）。
   */
  const showConversationInChat = (conversation: Conversation) => {
    if (!canShowChat) return
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    }
    // 收起全屏音乐播放器；音乐继续在后台/迷你播放器播放。
    if (useMusicStore.getState().open || useMusicStore.getState().pip) {
      useMusicStore.getState().setOpen(false)
    }
    setSelectedRowKeys([])
    selectionAnchorRef.current = null
    setActiveSearch(null)
    setSearchInput('')
    setSearchOpen(false)
    setSelectMode(false)
    setTreeOverlayOpen(false)
    setMobileMoreOpen(false)
    setActiveEntry(null)
    setContextMenu(null)
    setBlankMenu(null)
    setFolderOpen(false)
    setRenameEntry(null)
    setExtractEntry(null)
    setDetailEntry(null)
    setPreviewEntry(null)
    setEditEntry(null)
    setViewerPipActive(false)
    setShareEntry(null)
    setCompressTargets(null)
    setDestination(null)
    setSettingsOpen(false)
    const target = conversation.context_path || null
    if (target && target !== currentPath) {
      goTo(target)
    }
    changeView('chat')
  }

  const sharedPreviewEntry = useMemo(() => {
    if (!previewName) return null
    return entries.find((entry) => entry.type === 'file' && entry.name === previewName) ?? null
  }, [entries, previewName])

  const previewTarget = previewEntry ?? sharedPreviewEntry

  // 带 ?preview=xxx 的音频链接也交给音乐播放器，不再走文档预览。
  useEffect(() => {
    if (!previewTarget || previewKind(previewTarget) !== 'audio') return
    useMusicStore
      .getState()
      .playEntries(entries.length ? entries : [previewTarget], previewTarget.path)
    setPreviewEntry(null)
    if (previewName) updateQuery((next) => next.delete('preview'))
  }, [entries, previewName, previewTarget, updateQuery])

  /** Android 客户端：云盘里的 APK 单击即下载到 Download 目录，完成后直接唤起安装器。 */
  const installApkFromCloud = (entry: Entry) => {
    if (!window.DragonAndroid?.downloadAndInstallApk) {
      download(entry.path)
      return
    }
    modal.confirm({
      title: i18n.t('下载并安装 APK？'),
      content: i18n.t('「{{name}}」会下载到手机 Download 目录，完成后自动打开系统安装器。', {
        name: entry.name,
      }),
      okText: i18n.t('下载并安装'),
      cancelText: i18n.t('取消'),
      onOk: () => {
        let timer: number | undefined
        const finish = (ok: boolean, text?: string) => {
          if (timer !== undefined) window.clearTimeout(timer)
          timer = undefined
          delete window.__dragonApkProgress
          delete window.__dragonApkResult
          setApkTask(null)
          if (ok) message.success(i18n.t('下载完成，正在打开安装器'))
          else message.error(text || i18n.t('下载安装包失败'))
        }
        window.__dragonApkProgress = (percent) => {
          const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)))
          setApkTask((current) => (current ? { ...current, percent: value } : current))
        }
        window.__dragonApkResult = (ok, text) => finish(ok, text)
        setApkTask({ name: entry.name, percent: 0 })
        let started = false
        try {
          // 必须通过 DragonAndroid 对象调用：Java 桥方法不能脱离注入对象执行。
          started = window.DragonAndroid?.downloadAndInstallApk?.(
            webdavUrl(entry.path),
            entry.name,
          ) ?? false
        } catch (error) {
          finish(false, error instanceof Error ? error.message : String(error))
          return
        }
        if (!started) {
          finish(false, i18n.t('无法开始下载，请先在设置里允许安装未知应用'))
          return
        }
        // 兜底：原生一直没回调时不要让进度条永远停在 0%。
        timer = window.setTimeout(
          () => finish(false, i18n.t('下载没有开始，请重试')),
          20000,
        )
      },
    })
  }

  /** 交给系统应用打开；下载超过 250ms 才显示进度框，避免流式打开时闪一下。 */
  const runOpenWith = async (
    entry: Entry,
    mode: 'default' | 'app' | 'choose',
    appId?: string,
  ) => {
    let timer: number | undefined = window.setTimeout(() => {
      timer = undefined
      setOpenWithTask({ name: entry.name, percent: 0 })
    }, 250)
    try {
      return await openWithExternal(entry, mode, appId)
    } finally {
      if (timer !== undefined) window.clearTimeout(timer)
      setOpenWithTask(null)
    }
  }

  const openPreferredEntry = async (entry: Entry) => {
    const preferred = preferredAppFor(entry.name)
    if (!preferred) return
    const mode = preferred === '__default__' ? 'default' : 'app'
    const result = await runOpenWith(entry, mode, mode === 'app' ? preferred : undefined)
    if (!result.ok && !result.canceled) {
      message.error(
        i18n.t('无法打开文件：{{error}}', { error: result.error || i18n.t('未知错误') }),
      )
    }
  }

  // 客户端无法预览的类型（exe、rar、psd…）双击直接交给系统默认应用。
  const openSystemDefault = async (entry: Entry) => {
    const result = await runOpenWith(entry, 'default')
    if (!result.ok && !result.canceled) {
      message.error(
        i18n.t('无法打开文件：{{error}}', { error: result.error || i18n.t('未知错误') }),
      )
    }
  }

  const openEntryNow = (entry: Entry) => {
    if (entry.path === CLOUD_SOURCE_PATH) {
      if (loggedIn) goTo('/')
      else navigate('/_login')
      return
    }
    if (entry.type === 'directory' && !ensureDeviceAccess(entry.path)) return
    const isVolumeRoot =
      entry.path === DEVICE_ROOT ||
      /^\/_sdcard\/[^/]+$/.test(entry.path) ||
      (isDesktopLocalDevice() && Boolean(entry.localKind))
    if (
      isAndroidDevice() &&
      entry.type === 'directory' &&
      isDevicePath(entry.path) &&
      entry.limits.length === 0 &&
      !isVolumeRoot
    ) {
      // /Android/data、/Android/obb 等受系统限制的目录
      message.warning(i18n.t('系统限制访问该目录'))
      return
    }
    setActiveEntry(entry)
    selectionAnchorRef.current = entry.path
    const isApk = entry.type === 'file' && /\.apk$/i.test(entry.name)
    if (entry.type === 'directory') {
      goTo(entry.path)
    } else if (isApk && isDevicePath(entry.path)) {
      // 手机本机 APK：系统安装器
      deviceOpen(entry.path)
    } else if (isApk && window.DragonAndroid?.downloadAndInstallApk) {
      // 云盘 APK：下载到 Download 后安装
      installApkFromCloud(entry)
    } else if (
      isDesktopLocalDevice() &&
      isDevicePath(entry.path) &&
      ['docx', 'xlsx', 'none'].includes(previewKind(entry)) &&
      Boolean(extensionOf(entry.name))
    ) {
      // Office 等需要服务端转换或客户端无法预览的格式，本机文件直接交给系统程序打开。
      deviceOpen(entry.path)
    } else if (
      !isDevicePath(entry.path) &&
      isDesktopOpenWithAvailable() &&
      preferredAppFor(entry.name)
    ) {
      // 记住了「打开方式」的类型，双击直接交给系统应用。
      void openPreferredEntry(entry)
    } else if (
      !isDevicePath(entry.path) &&
      previewKind(entry) === 'none' &&
      extensionOf(entry.name) &&
      isDesktopOpenWithAvailable()
    ) {
      // 客户端预览不了的类型，默认用系统应用打开（下载阶段可取消）。
      void openSystemDefault(entry)
    } else if (previewKind(entry) === 'audio') {
      // 音频交给全局音乐播放器，播放列表取当前目录里的全部音频。
      useMusicStore.getState().playEntries(entries.length ? entries : [entry], entry.path)
    } else {
      setPreviewEntry(entry)
    }
  }

  const openEntry = (entry: Entry) => {
    if (entry.type === 'file' && isRemotePath(entry.path)) {
      const kind = previewKind(entry)
      if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
        void (async () => {
          const loadingKey = `remote-open-${entry.path}`
          try {
            const streaming = await initRemoteStream()
            if (!streaming) {
              let lastShown = -1
              message.loading({
                key: loadingKey,
                content: i18n.t('正在加载远程文件…'),
                duration: 0,
              })
              await ensureRemoteBlobUrl(entry.path, (loaded, total) => {
                const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0
                if (percent === lastShown) return
                lastShown = percent
                message.loading({
                  key: loadingKey,
                  content: i18n.t('正在加载远程文件… {{percent}}%', { percent }),
                  duration: 0,
                })
              })
              message.destroy(loadingKey)
            }
            openEntryNow(entry)
          } catch (error) {
            message.destroy(loadingKey)
            message.error(
              i18n.t('无法打开文件：{{error}}', {
                error: error instanceof Error ? error.message : String(error),
              }),
            )
          }
        })()
        return
      }
    }
    openEntryNow(entry)
  }

  const closePreview = () => {
    setPreviewEntry(null)
    setViewerPipActive(false)
    if (previewName) {
      updateQuery((next) => next.delete('preview'))
    }
  }

  // 右键「编辑」或预览页的「编辑」按钮：收起预览，打开全屏编辑器。
  const openEditor = (entry: Entry) => {
    closePreview()
    setEditEntry(entry)
  }

  const refresh = useCallback(() => {
    invalidateDirs([currentPath])
    void queryClient.invalidateQueries({ queryKey: ['quota'] })
    // 多窗口对拷：通知其它文件夹窗口刷新当前目录（对方只失效缓存，不再广播，避免回环）。
    postWindowMessage({ type: 'fs-changed' })
  }, [currentPath, queryClient])

  useEffect(() => {
    return onWindowMessage((message) => {
      if (message.type !== 'fs-changed') return
      invalidateDirs([currentPath])
      void queryClient.invalidateQueries({ queryKey: ['quota'] })
    })
  }, [currentPath, queryClient])

  // 文件夹子窗口：标题显示当前目录名，便于在多窗口/任务栏中区分。
  useEffect(() => {
    if (!isFolderChildWindow()) return
    let label = ''
    if (currentPath === DEVICE_ROOT) label = i18n.t('此电脑')
    else if (currentPath === REMOTE_ROOT) label = i18n.t('远程设备')
    else if (currentPath !== '/') {
      const raw = currentPath.split('/').filter(Boolean).pop() || ''
      try {
        label = decodeURIComponent(raw)
      } catch {
        label = raw
      }
    }
    setChildWindowTitle(label ? `${label} - ${i18n.t('Dragon 云盘')}` : i18n.t('Dragon 云盘'))
  }, [currentPath])

  const canUpload = data?.self ? can('upload', data.self) : false
  const selectedEntries = entries.filter((entry) => selectedRowKeys.includes(entry.path))
  const showMobileNav = isMobile && !embed && selectedEntries.length === 0
  // 移动端右侧剪贴板小把手：剪贴板非空时显示绿色把手和数量，点开后从左滑出面板。
  const showMobileClipboardHandle =
    isMobile && !embed && !moduleView && clipboardEntries.length > 0
  const canDeleteSelection =
    selectedEntries.length > 0 && selectedEntries.every((entry) => can('delete', entry))

  const currentSelection = () =>
    selectedEntries.length
      ? selectedEntries
      : activeEntry && entries.some((entry) => entry.path === activeEntry.path)
        ? [activeEntry]
        : []

  // 桌面客户端（即使窗口较窄使用紧凑布局）也遵循「文件打开方式」设置；浏览器移动端始终单击打开。
  const doubleClickOpen =
    (isDesktop() || !isMobile) && resolveFileOpenMode(fileOpenMode) === 'double'

  /** 网格/列表的单击选中：只保留当前项，并把它记为范围选择的锚点。 */
  const selectSingleEntry = (entry: Entry) => {
    selectionAnchorRef.current = entry.path
    setActiveEntry(entry)
    setSelectedRowKeys([entry.path])
  }

  /** 网格 Ctrl/⌘ 点选：不进入旧的 selectMode/复选框模式。 */
  const toggleGridSelection = (entry: Entry) => {
    selectionAnchorRef.current = entry.path
    setActiveEntry(entry)
    setSelectedRowKeys((keys) =>
      keys.includes(entry.path)
        ? keys.filter((key) => key !== entry.path)
        : [...keys, entry.path],
    )
  }

  /** Shift+点击：从锚点到当前项的连续区间；锚点本身保持不变。 */
  const selectRangeTo = (entry: Entry) => {
    const toIndex = entries.findIndex((item) => item.path === entry.path)
    if (toIndex < 0) return
    const anchorPath = selectionAnchorRef.current
    const fromIndex = anchorPath
      ? entries.findIndex((item) => item.path === anchorPath)
      : -1
    const start = fromIndex < 0 ? toIndex : Math.min(fromIndex, toIndex)
    const end = fromIndex < 0 ? toIndex : Math.max(fromIndex, toIndex)
    setSelectedRowKeys(entries.slice(start, end + 1).map((item) => item.path))
    setActiveEntry(entry)
    if (fromIndex < 0) selectionAnchorRef.current = entry.path
  }

  const copyEntries = (items: Entry[], mode: ClipboardMode) => {
    if (!items.length) {
      message.info(i18n.t('请先选择文件或文件夹'))
      return
    }
    const allowed = items.filter((entry) =>
      mode === 'cut' ? can('delete', entry) : can('download', entry),
    )
    if (!allowed.length) {
      message.warning(mode === 'cut' ? i18n.t('没有可剪切的项目') : i18n.t('没有可复制的项目'))
      return
    }
    setClipboard(mode, allowed, currentPath)
    const verb = mode === 'cut' ? i18n.t('已剪切') : i18n.t('已复制')
    // 剪切只用于站内移动：不把文件下载到本机临时目录，立即完成。
    if (mode === 'cut') {
      message.success(i18n.t('{{verb}} {{count}} 项', { verb, count: allowed.length }))
      return
    }
    if (isDesktop() && typeof window.dragonDesktop?.copyFiles === 'function') {
      const desktop = window.dragonDesktop
      const canProgress =
        typeof desktop.onCopyFilesProgress === 'function'
        && typeof desktop.cancelCopyFiles === 'function'
      const key = 'dragon-system-copy'
      const report = (result: DragonDesktopCopyResult) => {
        if (result.canceled) {
          message.info(i18n.t('已取消复制到系统剪贴板'))
          return
        }
        if (result.ok) {
          const failed = result.failed
            ? i18n.t('，{{count}} 项无法转换', { count: result.failed })
            : ''
          message.success({
            content: i18n.t('{{verb}} {{count}} 项（站内 + 系统剪贴板{{failed}}）', {
              verb,
              count: allowed.length,
              failed,
            }),
            key,
          })
        } else {
          message.warning({
            content: i18n.t('已复制到站内剪贴板；系统剪贴板写入失败{{detail}}', {
              detail: result.error ? `：${result.error}` : '',
            }),
            key,
          })
        }
      }
      if (canProgress) {
        let active = true
        const initialName =
          allowed.length === 1
            ? allowed[0].name
            : i18n.t('{{count}} 项', { count: allowed.length })
        const taskId = createBackgroundTask(
          i18n.t('正在准备系统剪贴板…'),
          initialName,
          1,
        )
        backgroundCancelersRef.current.set(taskId, () => cancelCopyToSystemClipboard())
        // 旧版客户端只回传百分比，文件（非目录）时用总大小估算已传字节以便显示速度。
        const knownCopyTotal = allowed.every((entry) => entry.type !== 'directory')
          ? allowed.reduce((sum, entry) => sum + Math.max(0, Number(entry.size) || 0), 0)
          : 0
        void copyToSystemClipboard(allowed, (info) => {
          if (!active) return
          const percent = Math.max(0, Math.min(99, Math.round(Number(info?.percent) || 0)))
          const loaded = Number(info?.loaded)
          const total = Number(info?.total)
          let bytes: Partial<BackgroundTask> = {}
          if (Number.isFinite(loaded) && Number.isFinite(total) && total > 0) {
            bytes = { loaded: Math.max(0, loaded), total }
          } else if (knownCopyTotal > 0 && info?.phase === 'transfer') {
            const ratio = Math.max(0, Math.min(1, (percent - 5) / 94))
            bytes = { loaded: Math.round(knownCopyTotal * ratio), total: knownCopyTotal }
          }
          updateBackgroundTask(taskId, {
            percent,
            ...(info?.name ? { name: info.name } : {}),
            ...bytes,
          })
        })
          .then((result) => {
            active = false
            removeBackgroundTask(taskId)
            report(result)
          })
          .catch((error: unknown) => {
            active = false
            removeBackgroundTask(taskId)
            message.warning({
              content: i18n.t('已复制到站内剪贴板；系统剪贴板写入失败{{detail}}', {
                detail: error ? `：${error instanceof Error ? error.message : String(error)}` : '',
              }),
              key,
            })
          })
      } else {
        message.loading({ content: i18n.t('正在准备系统剪贴板…'), key, duration: 0 })
        void copyToSystemClipboard(allowed).then(report)
      }
    } else {
      message.success(i18n.t('{{verb}} {{count}} 项', { verb, count: allowed.length }))
    }
  }

  const copySelection = (mode: ClipboardMode) => copyEntries(currentSelection(), mode)

  const runTransfers = async (
    title: string,
    items: { entry: Entry; target: string; mode: 'copy' | 'cut' }[],
  ): Promise<{ success: number; failed: number; aborted: boolean; error?: string }> => {
    const taskId = createBackgroundTask(title, items[0]?.entry.name ?? '', 5)
    const controller = new AbortController()
    backgroundCancelersRef.current.set(taskId, () => controller.abort())
    let success = 0
    let failed = 0
    let aborted = false
    let firstError = ''
    let completedBytes = 0
    let currentBytesTotal = 0
    try {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        const basePercent = (index / items.length) * 100
        currentBytesTotal = 0
        updateBackgroundTask(taskId, {
          name: item.entry.name,
          percent: Math.max(5, Math.round(basePercent)),
        })
        try {
          await transferEntry(
            {
              source: item.entry.path,
              target: item.target,
              mode: item.mode,
              type: item.entry.type,
              size: item.entry.size,
            },
            (progress) => {
              if (controller.signal.aborted) return
              const withinItem = Math.max(0, Math.min(100, Number(progress.percent) || 0))
              const itemTotal = Math.max(0, Number(progress.total) || 0)
              const itemDone = Math.max(0, Number(progress.done) || 0)
              currentBytesTotal = itemTotal
              updateBackgroundTask(taskId, {
                name: item.entry.name,
                percent: Math.max(
                  5,
                  Math.min(99, Math.round(basePercent + (withinItem / 100) * (100 / items.length))),
                ),
                ...(itemTotal > 0
                  ? {
                      loaded: completedBytes + Math.min(itemDone, itemTotal),
                      total: completedBytes + itemTotal,
                    }
                  : {}),
              })
            },
            controller.signal,
          )
          completedBytes += currentBytesTotal
          success += 1
        } catch (error) {
          if (controller.signal.aborted) {
            aborted = true
            break
          }
          failed += 1
          if (!firstError) {
            firstError = error instanceof Error ? error.message : String(error || '')
          }
        }
      }
    } finally {
      removeBackgroundTask(taskId)
      invalidateAllDirs()
    }
    return { success, failed, aborted, error: firstError || undefined }
  }

  // 桌面端：云盘文件/文件夹保存到用户选择的本机目录。
  const saveEntryToLocal = async (entry: Entry) => {
    const directory = await chooseLocalDirectory()
    if (!directory) return
    try {
      const target = await uniquePath(
        joinPath(directory, entry.name),
        entry.type === 'directory',
      )
      const result = await runTransfers(i18n.t('正在保存到本机'), [
        { entry, target, mode: 'copy' },
      ])
      if (result.aborted) {
        message.info(i18n.t('已取消保存'))
      } else if (result.failed) {
        message.error(
          result.error
            ? `${i18n.t('保存失败，请检查目标目录是否可写')}：${result.error}`
            : i18n.t('保存失败，请检查目标目录是否可写'),
        )
      } else {
        message.success(i18n.t('已保存到本机'))
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : i18n.t('保存失败'))
    }
  }

  // 云盘与手机之间的粘贴：逐项分块传输，剪切在全部成功后再删除源。
  const pasteAcrossBackends = async (only?: Entry[]) => {
    const clip = useClipboardStore.getState()
    const entriesToPaste = only?.length ? only : clip.entries
    const action = clip.mode === 'cut' ? i18n.t('移动') : i18n.t('复制')
    pastingRef.current = true
    const items: { entry: Entry; target: string; mode: 'copy' | 'cut' }[] = []
    const remaining: Entry[] = []
    try {
      for (const entry of entriesToPaste) {
        if (clip.mode === 'cut' ? !can('delete', entry) : !can('download', entry)) {
          remaining.push(entry)
          continue
        }
        try {
          const target = await uniquePath(
            joinPath(currentPath, entry.name),
            entry.type === 'directory',
          )
          items.push({ entry, target, mode: clip.mode === 'cut' ? 'cut' : 'copy' })
        } catch {
          remaining.push(entry)
        }
      }
      const targetLabel = targetBackendLabel(currentPath)
      const result = items.length
        ? await runTransfers(
          i18n.t('正在{{action}}到{{target}}', { action, target: targetLabel }),
          items,
        )
        : { success: 0, failed: entriesToPaste.length, aborted: false }
      if (clip.mode === 'cut') {
        if (result.aborted || result.failed || remaining.length) {
          // 有失败/取消时保留整个剪贴板，避免漏掉未传输成功的项。
          setClipboard('cut', clip.entries, clip.sourcePath)
        } else if (entriesToPaste.length >= clip.entries.length) {
          clearClipboard()
        } else {
          // 逐项粘贴：只从剪切板中移除已成功粘贴的项，其余保留。
          const donePaths = new Set(entriesToPaste.map((entry) => entry.path))
          const left = clip.entries.filter((entry) => !donePaths.has(entry.path))
          if (left.length) setClipboard('cut', left, clip.sourcePath)
          else clearClipboard()
        }
      }
      refresh()
      if (!result.success) {
        message.error(
          result.error
            ? `${i18n.t('跨端{{action}}失败', { action })}：${result.error}`
            : i18n.t('跨端{{action}}失败', { action }),
        )
      } else if (result.aborted) {
        message.warning(i18n.t('已取消，成功 {{count}} 项', { count: result.success }))
      } else if (result.failed) {
        message.warning(
          i18n.t('已{{action}} {{success}} 项，失败 {{failed}} 项', {
            action,
            success: result.success,
            failed: result.failed,
          }),
        )
      } else {
        message.success(i18n.t('已{{action}} {{count}} 项', { action, count: result.success }))
      }
    } finally {
      pastingRef.current = false
    }
  }

  const pasteFromInternalClipboard = async (only?: Entry[]) => {
    if (pastingRef.current) {
      message.info(i18n.t('已有粘贴任务正在进行'))
      return
    }
    const clip = useClipboardStore.getState()
    if (!clip.entries.length) {
      message.info(i18n.t('剪贴板为空'))
      return
    }
    const entriesToPaste = only?.length ? only : clip.entries
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许写入'))
      return
    }
    if (backendKind(clip.sourcePath) !== backendKind(currentPath)) {
      await pasteAcrossBackends(entriesToPaste)
      return
    }

    pastingRef.current = true
    const action = clip.mode === 'cut' ? i18n.t('移动') : i18n.t('复制')
    const total = entriesToPaste.length
    const controller = new AbortController()
    const taskId = createBackgroundTask(
      i18n.t('正在{{action}} {{count}} 项…', { action, count: total }),
      entriesToPaste[0]?.name || '',
      5,
    )
    backgroundCancelersRef.current.set(taskId, () => controller.abort())

    let success = 0
    let failed = 0
    let noop = 0
    let canceled = false
    let completedBytes = 0
    let currentBytesTotal = 0
    const skipped: string[] = []
    const subsetPaths = new Set(entriesToPaste.map((entry) => entry.path))
    // 逐项粘贴时，不在本次粘贴范围内的剪贴板项先保留。
    const remainingPaths = new Set(
      clip.entries
        .filter((entry) => !subsetPaths.has(entry.path))
        .map((entry) => entry.path),
    )
    const sourceDirs = new Set<string>()
    const updateTask = (index: number, name: string, completed = false) => {
      if (controller.signal.aborted) return
      updateBackgroundTask(taskId, {
        name,
        percent: Math.min(
          99,
          Math.max(5, Math.round((((completed ? index + 1 : index) / total) * 100))),
        ),
      })
    }
    const pushUnprocessed = (startIndex: number) => {
      for (let index = startIndex; index < entriesToPaste.length; index += 1) {
        remainingPaths.add(entriesToPaste[index].path)
      }
    }

    try {
      for (let index = 0; index < entriesToPaste.length; index += 1) {
        const entry = entriesToPaste[index]
        if (controller.signal.aborted) {
          canceled = true
          pushUnprocessed(index)
          break
        }
        if (clip.mode === 'cut' ? !can('delete', entry) : !can('download', entry)) {
          failed += 1
          remainingPaths.add(entry.path)
          updateTask(index, entry.name, true)
          continue
        }
        if (entry.type === 'directory' && isSameOrInside(currentPath, entry.path)) {
          skipped.push(entry.name)
          remainingPaths.add(entry.path)
          updateTask(index, entry.name, true)
          continue
        }
        const rawTarget = joinPath(currentPath, entry.name)
        if (clip.mode === 'cut' && normalizePath(rawTarget) === normalizePath(entry.path)) {
          noop += 1
          remainingPaths.add(entry.path)
          updateTask(index, entry.name, true)
          continue
        }
        try {
          currentBytesTotal = 0
          updateTask(index, entry.name)
          const target = await uniquePath(
            rawTarget,
            entry.type === 'directory',
            controller.signal,
          )
          if (controller.signal.aborted) {
            canceled = true
            pushUnprocessed(index)
            break
          }
          const reportItemProgress = (progress: {
            percent: number
            loaded?: number
            total?: number
          }) => {
            if (controller.signal.aborted || !progress) return
            const within = Math.max(0, Math.min(100, Number(progress.percent) || 0))
            const loaded = Number(progress.loaded)
            const itemTotal = Number(progress.total)
            const bytes =
              Number.isFinite(loaded) && Number.isFinite(itemTotal) && itemTotal > 0
                ? (() => {
                    currentBytesTotal = itemTotal
                    return {
                      loaded: completedBytes + Math.max(0, Math.min(loaded, itemTotal)),
                      total: completedBytes + itemTotal,
                    }
                  })()
                : {}
            updateBackgroundTask(taskId, {
              name: entry.name,
              percent: Math.max(
                5,
                Math.min(99, Math.round(((index + within / 100) / total) * 100)),
              ),
              ...bytes,
            })
          }
          if (clip.mode === 'cut') {
            await move(entry.path, target, false, 600_000, controller.signal, reportItemProgress)
          } else {
            await copy(entry.path, target, false, 600_000, controller.signal, reportItemProgress)
          }
          completedBytes += currentBytesTotal
          currentBytesTotal = 0
          success += 1
          sourceDirs.add(dirname(entry.path))
          updateTask(index, entry.name, true)
        } catch (error) {
          currentBytesTotal = 0
          if (controller.signal.aborted) {
            canceled = true
            pushUnprocessed(index)
            break
          }
          failed += 1
          remainingPaths.add(entry.path)
          updateTask(index, entry.name, true)
        }
      }
    } finally {
      removeBackgroundTask(taskId)
      pastingRef.current = false
    }

    refresh()
    if (sourceDirs.size) invalidateAllDirs()
    if (clip.mode === 'cut') {
      const left = clip.entries.filter((entry) => remainingPaths.has(entry.path))
      if (left.length) setClipboard('cut', left, clip.sourcePath)
      else clearClipboard()
    }

    if (canceled) {
      const cancelParts = [
        success
          ? i18n.t('已取消，成功 {{count}} 项', { count: success })
          : i18n.t('已取消'),
      ]
      if (failed) cancelParts.push(i18n.t('失败 {{count}} 项', { count: failed }))
      message.warning(cancelParts.join(i18n.t('，')))
      return
    }

    const parts: string[] = []
    if (success) parts.push(i18n.t('已{{action}} {{count}} 项', { action, count: success }))
    if (failed) parts.push(i18n.t('失败 {{count}} 项', { count: failed }))
    if (skipped.length) {
      parts.push(i18n.t('跳过 {{count}} 项（不能粘贴到自身子目录）', { count: skipped.length }))
    }
    if (noop) parts.push(i18n.t('已在当前目录 {{count}} 项', { count: noop }))
    const content = parts.join(i18n.t('，')) || i18n.t('{{action}}失败', { action })

    if (success && !failed && !skipped.length) {
      message.success(content)
    } else if (success || skipped.length || noop) {
      message.warning(content)
    } else {
      message.error(content)
    }
  }

  const pasteClipboard = async (only?: Entry[]) => {
    if (pastingRef.current) {
      message.info(i18n.t('已有粘贴任务正在进行'))
      return
    }
    if (!only?.length && isDesktop() && !deviceMode && typeof window.dragonDesktop?.pasteFiles === 'function') {
      const desktop = window.dragonDesktop
      const canProgress =
        typeof desktop.onPasteFilesProgress === 'function'
        && typeof desktop.cancelPasteFiles === 'function'
      const key = 'dragon-system-paste'
      let system: DragonDesktopPasteResult
      let showedLoading = false
      if (canProgress) {
        pastingRef.current = true
        let active = true
        const taskId = createBackgroundTask(i18n.t('正在处理系统剪贴板…'), '', 1)
        backgroundCancelersRef.current.set(taskId, () => cancelImportFromSystemClipboard())
        try {
          system = await importFromSystemClipboard(currentPath, (info) => {
            if (!active) return
            const percent = Math.max(0, Math.min(99, Math.round(Number(info?.percent) || 0)))
            const loaded = Number(info?.loaded)
            const total = Number(info?.total)
            updateBackgroundTask(taskId, {
              percent,
              ...(info?.name ? { name: info.name } : {}),
              ...(Number.isFinite(loaded) && Number.isFinite(total) && total > 0
                ? { loaded: Math.max(0, loaded), total }
                : {}),
            })
          }).catch((error: unknown) => ({
            status: 'error' as const,
            error: error instanceof Error ? error.message : String(error),
          }))
        } finally {
          active = false
          pastingRef.current = false
          removeBackgroundTask(taskId)
        }
      } else {
        pastingRef.current = true
        showedLoading = true
        message.loading({ content: i18n.t('正在处理系统剪贴板…'), key, duration: 0 })
        system = await importFromSystemClipboard(currentPath).catch((error: unknown) => ({
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        }))
        pastingRef.current = false
      }

      if (system.status === 'canceled' || system.canceled) {
        const imported = system.imported?.length ?? 0
        if (showedLoading) message.destroy(key)
        if (imported > 0) {
          refresh()
          message.warning(i18n.t('已取消粘贴，已导入 {{count}} 项', { count: imported }))
        } else {
          message.info(i18n.t('已取消粘贴'))
        }
        return
      }

      if (system.status === 'imported') {
        const count = system.imported?.length ?? 0
        if (system.failed?.length) {
          message.warning({
            content: i18n.t('已从系统剪贴板导入 {{count}} 项，{{failed}} 项失败：{{detail}}', {
              count,
              failed: system.failed.length,
              detail: system.failed[0]?.error ?? '',
            }),
            key,
          })
        } else {
          message.success({
            content: i18n.t('已从系统剪贴板导入 {{count}} 项', { count }),
            key,
          })
        }
        refresh()
        return
      }
      if (system.status === 'error') {
        message.error({ content: system.error || i18n.t('从系统剪贴板导入失败'), key })
        return
      }
      if (showedLoading) message.destroy(key)
    }
    await pasteFromInternalClipboard(only)
  }

  const pasteClipboardItem = (entry: Entry) => {
    setClipboardPanelOpen(false)
    void pasteClipboard([entry])
  }

  const pasteAllClipboard = () => {
    setClipboardPanelOpen(false)
    void pasteClipboard()
  }

  const totalSize = useMemo(
    () => entries.reduce((sum, entry) => (entry.type === 'file' ? sum + entry.size : sum), 0),
    [entries],
  )
  const quota = deviceMode || remoteMode ? null : quotaQuery.data
  const quotaPercent =
    quota && quota.total > 0 ? Math.min(100, Math.round((quota.used / quota.total) * 100)) : 0
  const statusText =
    entries.length > 0
      ? `${searchActive ? `${t('搜索')} ` : ''}${t('{{count}} 项', {
        count: entries.length,
      })}${totalSize > 0 ? ` · ${formatBytes(totalSize)}` : ''}${
        effectiveSearch && (searchQuery.data?.length ?? 0) > 500
          ? t('（上限 500）')
          : ''
      }`
      : ''

  const queueFiles = async (
    files: File[],
    targetPath = currentPath,
    allowed = canUpload,
  ) => {
    if (!files.length) return
    if (!allowed) {
      message.warning(i18n.t('当前目录不允许上传'))
      return
    }
    try {
      const existing =
        normalizePath(targetPath) === normalizePath(currentPath)
          ? new Set(entries.map((entry) => normalizePath(entry.path)))
          : new Set(
              (await listDirectory(targetPath)).entries.map((entry) =>
                normalizePath(entry.path),
              ),
            )
      const targets = files.map((file) => {
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath
        return {
          name: relative || file.name,
          path: joinPath(targetPath, relative || file.name),
        }
      })
      const conflicts = targets.filter((item) => existing.has(normalizePath(item.path)))
      let overwrite = false
      if (conflicts.length) {
        const names = conflicts
          .slice(0, 3)
          .map((item) => item.name)
          .join(i18n.t('、'))
        const more = conflicts.length > 3 ? i18n.t(' 等 {{count}} 个', { count: conflicts.length }) : ''
        overwrite = await new Promise<boolean>((resolve) => {
          modal.confirm({
            title: i18n.t('存在同名文件'),
            content: i18n.t(
              '目标目录中已有：{{names}}{{more}}。覆盖将替换同名文件，保留两者会自动重命名。',
              { names, more },
            ),
            okText: i18n.t('覆盖同名文件'),
            cancelText: i18n.t('保留两者'),
            onOk: () => resolve(true),
            onCancel: () => resolve(false),
          })
        })
      }
      await addFiles(files, targetPath, overwrite)
      message.success(i18n.t('已加入上传队列（{{count}} 个文件）', { count: files.length }))
    } catch (error) {
      message.error(error instanceof Error ? error.message : i18n.t('加入上传队列失败'))
    }
  }

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    void queueFiles(files)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragActive(false)
    const files = Array.from(event.dataTransfer.files)
    if (files.length) {
      void handleDroppedFiles(files, null, event.ctrlKey || event.metaKey)
    }
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    // 悬停在文件夹卡片上时由卡片自己显示「移动/复制到这里」，
    // 正在执行客户端原生拖出时也不显示上传遮罩。
    const overFolder =
      event.target instanceof Element
      && event.target.closest('.dragon-file-card.drop-target')
    if (overFolder || nativeDragRef.current) {
      setDragActive(false)
      return
    }
    setDragActive(true)
  }

  const openUpload = () => {
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许上传'))
      return
    }
    fileInputRef.current?.click()
  }

  const openFolderUpload = () => {
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许上传'))
      return
    }
    folderInputRef.current?.click()
  }

  const openNewFolder = () => {
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许上传'))
      return
    }
    setFolderName('')
    setFolderOpen(true)
  }

  const handleCreateFolder = async () => {
    const name = folderName.trim()
    if (!name) {
      message.warning(i18n.t('请输入文件夹名称'))
      return
    }
    if (/[\\/]/.test(name)) {
      message.warning(i18n.t('名称不能包含斜杠'))
      return
    }
    setBusy(true)
    try {
      await mkdir(joinPath(currentPath, name))
      message.success(i18n.t('文件夹已创建'))
      setFolderOpen(false)
      setFolderName('')
      refresh()
    } catch (error) {
      message.error(error instanceof Error ? error.message : i18n.t('创建文件夹失败'))
    } finally {
      setBusy(false)
    }
  }

  const openRename = (entry: Entry) => {
    setRenameEntry(entry)
    setRenameName(entry.name)
  }

  const handleRename = async () => {
    if (!renameEntry) return
    const name = renameName.trim()
    if (!name || name === renameEntry.name) {
      setRenameEntry(null)
      return
    }
    if (/[\\/]/.test(name)) {
      message.warning(i18n.t('名称不能包含斜杠'))
      return
    }
    setBusy(true)
    const previous = renameEntry
    const nextPath = joinPath(dirname(previous.path), name)
    try {
      await move(previous.path, nextPath)
      message.success(i18n.t('已重命名'))
      setRenameEntry(null)
      if (previous.type === 'directory') invalidateAllDirs()
      else invalidateDirs([dirname(previous.path), currentPath])
      if (
        previous.type === 'directory'
        && isSameOrInside(currentPath, previous.path)
      ) {
        goTo(`${nextPath}${currentPath.slice(previous.path.length)}`)
      } else {
        refresh()
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : i18n.t('重命名失败'))
    } finally {
      setBusy(false)
    }
  }

  const openExtract = (entry: Entry, password = '') => {
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许写入'))
      return
    }
    setExtractEntry(entry)
    setExtractName(stripArchiveExtension(entry.name))
    setExtractPassword(password)
  }

  // 压缩包预览里的「解压」：先关掉全屏预览，再打开现有解压对话框，避免层级冲突。
  const handleExtractFromPreview = (entry: Entry, password?: string) => {
    closePreview()
    openExtract(entry, password ?? '')
  }

  const handleExtract = async () => {
    if (!extractEntry) return
    const folder = extractName.trim()
    if (!folder) {
      message.warning(i18n.t('请输入解压后的文件夹名称'))
      return
    }
    if (/[\\/]/.test(folder)) {
      message.warning(i18n.t('名称不能包含斜杠'))
      return
    }
    const targetEntry = extractEntry
    const targetPath = joinPath(currentPath, folder)
    const password = extractPassword.trim() || undefined
    const controller = new AbortController()
    const taskId = createBackgroundTask(i18n.t('正在解压…'), targetEntry.name, 5)
    backgroundCancelersRef.current.set(taskId, () => controller.abort())
    setExtractEntry(null)
    try {
      const result = await extractArchive(
        targetEntry.path,
        targetPath,
        password,
        false,
        controller.signal,
      )
      message.success({
        content: i18n.t('已解压 {{count}} 个文件到「{{name}}」', {
          count: result.files,
          name: basename(result.path),
        }),
      })
      refresh()
    } catch (error) {
      if (controller.signal.aborted) {
        message.info(i18n.t('已取消解压'))
      } else {
        message.error(error instanceof Error ? error.message : i18n.t('解压失败'))
      }
    } finally {
      removeBackgroundTask(taskId)
    }
  }

  const openCompress = (items: Entry[]) => {
    const cloudItems = items.filter((entry) => !isDevicePath(entry.path))
    if (!cloudItems.length) {
      message.warning(i18n.t('本机文件暂不支持在界面内压缩'))
      return
    }
    if (cloudItems.length !== items.length) {
      message.warning(
        i18n.t('已忽略 {{count}} 个本机文件', { count: items.length - cloudItems.length }),
      )
    }
    if (!canUpload) {
      message.warning(i18n.t('当前目录不允许写入'))
      return
    }
    const base = cloudItems.length === 1
      ? stripArchiveExtension(cloudItems[0].name)
      : i18n.t('新建压缩包')
    setCompressTargets(cloudItems)
    setCompressName(`${base}.zip`)
    setCompressFormat('zip')
    setCompressPassword('')
  }

  const changeCompressFormat = (format: ArchiveFormat) => {
    setCompressFormat(format)
    // 用户没改过扩展名时跟着格式走，避免出现 “xxx.zip” 里装 7z 数据。
    setCompressName((current) => {
      const base = current.replace(/\.(zip|7z)$/i, '')
      return `${base || i18n.t('新建压缩包')}.${format}`
    })
  }

  const handleCompress = async () => {
    if (!compressTargets?.length) return
    let name = compressName.trim()
    if (!name) {
      message.warning(i18n.t('请输入压缩包名称'))
      return
    }
    if (/[\\/]/.test(name)) {
      message.warning(i18n.t('名称不能包含斜杠'))
      return
    }
    const extension = `.${compressFormat}`
    if (!name.toLowerCase().endsWith(extension)) name += extension

    const controller = new AbortController()
    const taskId = createBackgroundTask(i18n.t('正在压缩…'), name, 5)
    backgroundCancelersRef.current.set(taskId, () => controller.abort())
    const sources = compressTargets.map((entry) => entry.path)
    const targetPath = joinPath(currentPath, name)
    const format = compressFormat
    const password = format === '7z' ? compressPassword.trim() || undefined : undefined
    setCompressTargets(null)
    try {
      const result = await compressEntries(
        sources,
        targetPath,
        format,
        password,
        undefined,
        controller.signal,
      )
      message.success(i18n.t('已创建「{{name}}」', { name: basename(result.path) }))
      refresh()
    } catch (error) {
      if (controller.signal.aborted) {
        message.info(i18n.t('已取消压缩'))
      } else {
        message.error(error instanceof Error ? error.message : i18n.t('压缩失败'))
      }
    } finally {
      removeBackgroundTask(taskId)
    }
  }

  const deleteEntries = (items: Entry[]) => {
    const targets = items.filter((entry) => can('delete', entry))
    if (!targets.length) {
      message.warning(i18n.t('没有可删除的项目'))
      return
    }
    const single = targets.length === 1 ? targets[0] : null
    const desktopLocal = isDesktopLocalDevice()
    const permanentDelete = desktopLocal && targets.every((entry) => isNetworkLocalPath(entry.path))
    const localMessage = permanentDelete
      ? i18n.t('网络位置不支持回收站，删除后无法恢复。')
      : i18n.t('将移到 Windows 回收站，可从回收站还原。')
    modal.confirm({
      title: single
        ? i18n.t('删除「{{name}}」？', { name: single.name })
        : i18n.t('删除选中的 {{count}} 项？', { count: targets.length }),
      content: desktopLocal
        ? localMessage
        : single
          ? single.type === 'directory'
            ? i18n.t('文件夹及其内容将被删除，且不可恢复。')
            : i18n.t('文件将被删除，且不可恢复。')
          : i18n.t('选中的文件和文件夹将被删除，且不可恢复。'),
      okText: i18n.t('删除'),
      cancelText: i18n.t('取消'),
      okButtonProps: { danger: true },
      onOk: async () => {
        let failed = 0
        let lastError = ''
        const removedPaths = new Set<string>()
        const removedEntries: Entry[] = []
        for (const entry of targets) {
          try {
            await remove(entry.path, permanentDelete)
            removedPaths.add(entry.path)
            removedEntries.push(entry)
          } catch (error) {
            failed += 1
            lastError = error instanceof Error ? error.message : String(error)
          }
        }
        const remaining = selectedRowKeys.filter((key) => !removedPaths.has(String(key)))
        setSelectedRowKeys(remaining)
        if (!remaining.length) setSelectMode(false)
        const removedDir = removedEntries.find(
          (entry) => entry.type === 'directory' && isSameOrInside(currentPath, entry.path),
        )
        const removedDirectory = removedEntries.some((entry) => entry.type === 'directory')
        if (removedDir) {
          invalidateAllDirs()
          goTo(dirname(removedDir.path))
        } else {
          if (removedDirectory) invalidateAllDirs()
          else {
            invalidateDirs([
              ...removedEntries.map((entry) => dirname(entry.path)),
              currentPath,
            ])
          }
          refresh()
        }
        if (failed) {
          if (targets.length === 1 && lastError) {
            message.error(i18n.t('删除失败：{{message}}', { message: lastError }))
          } else {
            message.warning(i18n.t('部分项目删除失败（{{count}} 个）', { count: failed }))
          }
        } else if (targets.length > 1) {
          message.success(i18n.t('已删除选中项'))
        } else {
          message.success(i18n.t('已删除'))
        }
      },
    })
  }

  const confirmDelete = (entry: Entry) => deleteEntries([entry])
  const confirmBatchDelete = () => deleteEntries(selectedEntries)

  const handleDownload = (entry: Entry) => {
    // 云盘 APK 走「下载到 Download + 安装器」，和单击行为保持一致。
    if (
      entry.type === 'file'
      && !isDevicePath(entry.path)
      && /\.apk$/i.test(entry.name)
      && window.DragonAndroid?.downloadAndInstallApk
    ) {
      installApkFromCloud(entry)
      return
    }
    void downloadEntry(entry).catch((error) => {
      message.error(
        i18n.t('无法打开文件：{{error}}', {
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    })
  }

  const handleOpenWith = async (entry: Entry, choice: OpenWithChoice) => {
    if (choice.mode === 'preview') {
      const result = await forgetOpenWith(entry)
      if (!result.ok && result.error) message.error(result.error)
      openEntry(entry)
      return
    }
    if (choice.mode === 'forget') {
      const result = await forgetOpenWith(entry)
      if (result.ok) message.success(i18n.t('已恢复客户端默认打开方式'))
      else message.error(result.error || i18n.t('操作失败'))
      return
    }

    const result = await runOpenWith(
      entry,
      choice.mode,
      choice.mode === 'app' ? choice.appId : undefined,
    )
    if (!result.ok) {
      if (!result.canceled) {
        message.error(
          i18n.t('无法打开文件：{{error}}', { error: result.error || i18n.t('未知错误') }),
        )
      }
      return
    }
    if (choice.mode === 'app') {
      message.success(
        i18n.t('已记住：{{ext}} 使用 {{app}} 打开', {
          ext: extensionOf(entry.name),
          app: choice.appName,
        }),
      )
    } else if (choice.mode === 'default') {
      message.success(
        i18n.t('已记住：{{ext}} 使用系统默认应用打开', { ext: extensionOf(entry.name) }),
      )
    }
  }

  const openMove = (entry: Entry) => setDestination({ entries: [entry], mode: 'move' })
  const openCopy = (entry: Entry) => setDestination({ entries: [entry], mode: 'copy' })
  const openMoveMany = (items: Entry[]) => {
    if (items.length) setDestination({ entries: items, mode: 'move' })
  }
  const openCopyMany = (items: Entry[]) => {
    if (items.length) setDestination({ entries: items, mode: 'copy' })
  }

  // 网格拖拽、目录树、右键「移动到…」共用：同名自动加序号，跨端走传输流程。
  const transferEntriesTo = async (
    items: Entry[],
    targetPath: string,
    mode: 'move' | 'copy',
    targetEntry?: Entry,
  ) => {
    if (!items.length) return
    // 目录树里的“我的文件”是合成节点，没有 limits；是否可写交给服务端判断。
    if (targetEntry && targetEntry.path !== '/' && !can('upload', targetEntry)) {
      message.warning(i18n.t('目标文件夹不允许写入'))
      return
    }
    const action = mode === 'move' ? i18n.t('移动') : i18n.t('复制')
    const allowed = items.filter((entry) =>
      mode === 'move' ? can('delete', entry) : can('download', entry),
    )
    let skipped = items.length - allowed.length
    let noop = 0
    const valid: Entry[] = []
    for (const entry of allowed) {
      if (entry.type === 'directory' && isSameOrInside(targetPath, entry.path)) {
        skipped += 1
        continue
      }
      if (normalizePath(dirname(entry.path)) === normalizePath(targetPath)) {
        noop += 1
        continue
      }
      valid.push(entry)
    }
    if (!valid.length) {
      if (skipped) message.warning(i18n.t('没有可{{action}}的项目', { action }))
      else if (noop) message.info(i18n.t('已在该文件夹中'))
      return
    }

    const cross = backendKind(targetPath) !== backendKind(valid[0].path)
    const movedPairs: { entry: Entry; target: string }[] = []
    const completedEntries: Entry[] = []
    try {
      if (cross) {
        const rows: { entry: Entry; target: string; mode: 'cut' | 'copy' }[] = []
        for (const entry of valid) {
          const target = await uniquePath(
            joinPath(targetPath, entry.name),
            entry.type === 'directory',
          )
          rows.push({ entry, target, mode: mode === 'move' ? 'cut' : 'copy' })
        }
        const targetLabel = targetBackendLabel(targetPath)
        const result = await runTransfers(
          i18n.t('正在{{action}}到{{target}}', { action, target: targetLabel }),
          rows,
        )
        if (result.success > 0 && !result.aborted) {
          completedEntries.push(...rows.map((row) => row.entry))
        }
        if (
          mode === 'move'
          && !result.aborted
          && result.failed === 0
          && result.success === rows.length
        ) {
          for (const row of rows) {
            if (row.mode === 'cut') movedPairs.push({ entry: row.entry, target: row.target })
          }
        }
        if (result.aborted) {
          message.warning(i18n.t('已取消传输'))
        } else if (result.failed) {
          message.error(
            result.error
              ? `${i18n.t('{{action}}失败', { action })}：${result.error}`
              : i18n.t('{{action}}失败', { action }),
          )
        } else if (result.success) {
          message.success(
            result.success === 1
              ? i18n.t('已{{action}}', { action })
              : i18n.t('已{{action}} {{count}} 项', { action, count: result.success }),
          )
        }
      } else {
        const total = valid.length
        const controller = new AbortController()
        const taskId = createBackgroundTask(
          i18n.t('正在{{action}} {{count}} 项…', { action, count: total }),
          valid[0]?.name || '',
          5,
        )
        backgroundCancelersRef.current.set(taskId, () => controller.abort())
        let success = 0
        let failed = 0
        let canceled = false
        let firstError = ''
        let completedBytes = 0
        let currentBytesTotal = 0
        try {
          for (let index = 0; index < valid.length; index += 1) {
            const entry = valid[index]
            if (controller.signal.aborted) {
              canceled = true
              break
            }
            currentBytesTotal = 0
            updateBackgroundTask(taskId, {
              name: entry.name,
              percent: Math.min(99, Math.max(5, Math.round((index / total) * 100))),
            })
            try {
              const target = await uniquePath(
                joinPath(targetPath, entry.name),
                entry.type === 'directory',
                controller.signal,
              )
              if (controller.signal.aborted) {
                canceled = true
                break
              }
              const reportItemProgress = (progress: {
                percent: number
                loaded?: number
                total?: number
              }) => {
                if (controller.signal.aborted || !progress) return
                const within = Math.max(0, Math.min(100, Number(progress.percent) || 0))
                const loaded = Number(progress.loaded)
                const itemTotal = Number(progress.total)
                const bytes =
                  Number.isFinite(loaded) && Number.isFinite(itemTotal) && itemTotal > 0
                    ? (() => {
                        currentBytesTotal = itemTotal
                        return {
                          loaded: completedBytes + Math.max(0, Math.min(loaded, itemTotal)),
                          total: completedBytes + itemTotal,
                        }
                      })()
                    : {}
                updateBackgroundTask(taskId, {
                  name: entry.name,
                  percent: Math.max(
                    5,
                    Math.min(99, Math.round((index / total + (within / 100) / total) * 100)),
                  ),
                  ...bytes,
                })
              }
              if (mode === 'move') {
                await move(entry.path, target, false, 600_000, controller.signal, reportItemProgress)
              } else {
                await copy(entry.path, target, false, 600_000, controller.signal, reportItemProgress)
              }
              completedBytes += currentBytesTotal
              currentBytesTotal = 0
              if (mode === 'move') movedPairs.push({ entry, target })
              completedEntries.push(entry)
              success += 1
              updateBackgroundTask(taskId, {
                percent: Math.min(99, Math.max(5, Math.round(((index + 1) / total) * 100))),
              })
            } catch (error) {
              currentBytesTotal = 0
              if (controller.signal.aborted) {
                canceled = true
                break
              }
              failed += 1
              if (!firstError) {
                firstError = error instanceof Error ? error.message : String(error || '')
              }
            }
          }
        } finally {
          removeBackgroundTask(taskId)
        }
        if (canceled) {
          const cancelParts = [
            success
              ? i18n.t('已取消，成功 {{count}} 项', { count: success })
              : i18n.t('已取消'),
          ]
          if (failed) cancelParts.push(i18n.t('失败 {{count}} 项', { count: failed }))
          message.warning(cancelParts.join(i18n.t('，')))
        } else if (failed && !success) {
          message.error(
            firstError
              ? `${i18n.t('{{action}}失败', { action })}：${firstError}`
              : i18n.t('{{action}}失败', { action }),
          )
        } else if (failed) {
          message.warning(
            i18n.t('已{{action}} {{count}} 项，{{failed}} 项失败', {
              action,
              count: success,
              failed,
            }),
          )
        } else {
          message.success(
            success === 1
              ? i18n.t('已{{action}}', { action })
              : i18n.t('已{{action}} {{count}} 项', { action, count: success }),
          )
        }
      }
    } catch (error) {
      message.error(
        error instanceof Error
          ? error.message
          : mode === 'move'
            ? i18n.t('移动失败')
            : i18n.t('复制失败'),
      )
      return
    }

    if (mode === 'move') {
      setSelectedRowKeys((keys) =>
        keys.filter(
          (key) => !completedEntries.some((entry) => entry.path === key),
        ),
      )
    }
    // 可能移动/复制了目录，子路径的缓存和目录树节点一并失效。
    const movedAncestor = movedPairs.find(
      (pair) => pair.entry.type === 'directory' && isSameOrInside(currentPath, pair.entry.path),
    )
    invalidateAllDirs()
    if (movedAncestor) {
      goTo(`${movedAncestor.target}${currentPath.slice(movedAncestor.entry.path.length)}`)
    } else {
      refresh()
    }
  }

  const handleDestination = (destinationDir: string) => {
    if (!destination) return
    const { entries: items, mode } = destination
    setDestination(null)
    void transferEntriesTo(items, destinationDir, mode)
  }

  const handleDroppedFiles = async (
    files: File[],
    folder: Entry | null,
    copy: boolean,
  ) => {
    if (!files.length) return
    // 桌面客户端拖出的文件在窗口内松手时，dataTransfer 里是本地缓存文件；
    // 先反查它属于哪个云盘条目，走站内移动/复制，而不是再上传一份。
    let draggedPaths = await resolveDragOutPaths(files)
    // 桌面端本机文件拖拽走原生拖出，拖回窗口时 dataTransfer 里是原始本机路径，
    // 反查成当前列表里的条目，避免被当成外部文件上传（复制）一份。
    if (!draggedPaths.length && isDesktopLocalDevice()) {
      const nativePaths = window.dragonDesktop?.pathsForFiles?.(files) ?? []
      if (nativePaths.length) {
        const wanted = new Set(
          nativePaths.map((native) => fromNativePath(native).toLowerCase()),
        )
        draggedPaths = entries
          .filter((entry) => wanted.has(entry.path.toLowerCase()))
          .map((entry) => entry.path)
      }
    }
    if (draggedPaths.length) {
      const sources = draggedPaths
        .map((path) => entries.find((entry) => entry.path === path))
        .filter((entry): entry is Entry => Boolean(entry))
      if (!sources.length) {
        message.warning(i18n.t('拖拽来源已失效，请重新拖动'))
        return
      }
      if (!folder) {
        message.info(i18n.t('已在该文件夹中'))
        return
      }
      await transferEntriesTo(sources, folder.path, copy ? 'copy' : 'move', folder)
      return
    }
    if (nativeDragRef.current) {
      message.warning(i18n.t('拖拽来源已失效，请重新拖动'))
      return
    }
    // 目录树根节点是合成的「我的文件」，没有 limits，交给服务端判断。
    if (folder && folder.path !== '/' && !can('upload', folder)) {
      message.warning(i18n.t('目标文件夹不允许写入'))
      return
    }
    const allowed = folder
      ? folder.path === '/' || can('upload', folder)
      : canUpload
    await queueFiles(files, folder?.path ?? currentPath, allowed)
  }

  // 桌面客户端：把文件交给主进程下载，再发起系统拖拽；浏览器环境返回 false
  // 走 HTML5 拖拽。是否还按着鼠标由主进程用 GetAsyncKeyState 判断——渲染进程
  // 在 dragstart 里 preventDefault 后可能收到合成的 mouseup，不能作为依据。
  const beginDragOut = (items: Entry[]): boolean => {
    if (!isDesktopDragOutAvailable() || !items.length) return false
    if (items.some((entry) => entry.type !== 'file')) return false
    // Windows 本机文件直接以真实路径拖出，不需要像云盘那样先下载到缓存。
    if (isDesktopLocalDevice() && items.every((entry) => isDevicePath(entry.path))) {
      const nativePaths = items.map((entry) => toNativePath(entry.path))
      const session = dragOutSessionRef.current + 1
      dragOutSessionRef.current = session
      nativeDragRef.current = true
      void window.dragonDesktop?.localFs
        ?.startDrag(nativePaths)
        .then((result) => {
          if (dragOutSessionRef.current !== session) return
          if (!result.ok && !result.released) {
            message.error(result.error || i18n.t('拖出文件失败'))
          }
        })
        .catch((error: unknown) => {
          message.error(error instanceof Error ? error.message : i18n.t('拖出文件失败'))
        })
        .finally(() => {
          if (dragOutSessionRef.current === session) nativeDragRef.current = false
        })
      return true
    }
    if (items.some((entry) => isDevicePath(entry.path))) return false
    const session = dragOutSessionRef.current + 1
    dragOutSessionRef.current = session
    nativeDragRef.current = true
    const displayName =
      items.length > 1
        ? i18n.t('{{count}} 个文件', { count: items.length })
        : items[0].name
    let preparedDone = false
    // 缓存命中或小文件很快就绪时不弹进度框；超过 250ms 仍未就绪才显示。
    const showTimer = window.setTimeout(() => {
      if (dragOutSessionRef.current !== session || preparedDone) return
      setDragOutTask({ name: displayName, percent: 0 })
    }, 250)
    void startDragOut(items).then(async (prepared) => {
      preparedDone = true
      window.clearTimeout(showTimer)
      try {
        if (dragOutSessionRef.current !== session) return
        if (!prepared.ok) {
          if (!prepared.canceled) message.error(prepared.error || i18n.t('拖出文件失败'))
          return
        }
        // 下载完成，马上进入原生拖拽，收起进度框。
        setDragOutTask(null)
        const result = await startDragOutSession()
        if (dragOutSessionRef.current !== session) return
        if (result.released || (result.ok && result.dragged === false)) {
          message.info(i18n.t('文件已准备好，可重新拖出'))
        } else if (!result.ok) {
          message.error(result.error || i18n.t('拖出文件失败'))
        }
      } finally {
        window.clearTimeout(showTimer)
        if (dragOutSessionRef.current === session) {
          nativeDragRef.current = false
          setDragOutTask(null)
        }
      }
    })
    return true
  }

  // 云盘文件在桌面端由网格的指针拖拽接管：窗口内松手走站内移动/复制，
  // 指针真正移出窗口时才调 beginDragOut 下载并发起原生拖出。
  const isCloudDragOutItems = (items: Entry[]): boolean =>
    isDesktopDragOutAvailable()
    && items.length > 0
    && items.every((entry) => entry.type === 'file')
    && !items.some((entry) => isDevicePath(entry.path))

  const handleGridDragStart = (
    items: Entry[],
    event: DragEvent<HTMLDivElement>,
  ): 'native' | void => {
    if (isCloudDragOutItems(items)) {
      event.preventDefault()
      return
    }
    if (!beginDragOut(items)) return
    event.preventDefault()
    return 'native'
  }

  const openContextMenu = (entry: Entry, event: PointEvent) => {
    event.preventDefault?.()
    setBlankMenu(null)
    setActiveEntry(entry)
    // 列表/移动端保持原行为：右键只打开该项的操作菜单，不改变选区。
    setContextMenu({ entry, entries: [entry], ...clampMenu(event.clientX, event.clientY, 210, 460) })
  }

  // 左侧目录树右键：菜单动作直接作用于该目录节点，不改变当前网格选区。
  const openTreeContextMenu = (entry: Entry, event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setBlankMenu(null)
    setContextMenu({
      entry,
      entries: [entry],
      ...clampMenu(event.clientX, event.clientY, 210, 460),
    })
  }

  // 网格右键：选中项右键保留整个选区，未选中项右键改为只选它；Ctrl/⌘ 右键追加。
  const openGridContextMenu = (
    entry: Entry,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => {
    event.preventDefault()
    setBlankMenu(null)
    setActiveEntry(entry)
    const ctrl = event.ctrlKey || event.metaKey
    const isSelected = selectedRowKeys.includes(entry.path)
    let menuEntries: Entry[]
    if (isSelected) {
      menuEntries = selectedEntries.length ? selectedEntries : [entry]
      if (menuEntries.length <= 1) selectionAnchorRef.current = entry.path
    } else if (ctrl) {
      menuEntries = [...selectedEntries, entry]
      setSelectedRowKeys(menuEntries.map((item) => item.path))
      selectionAnchorRef.current = entry.path
    } else {
      menuEntries = [entry]
      setSelectedRowKeys([entry.path])
      selectionAnchorRef.current = entry.path
    }
    setContextMenu({
      entry,
      entries: menuEntries,
      ...clampMenu(event.clientX, event.clientY, 210, 460),
    })
  }

  const openSelectionMenu = (items: Entry[], x: number, y: number) => {
    if (!items.length) return
    setContextMenu({
      entry: items[0],
      entries: items,
      ...clampMenu(x, y, 210, 460),
    })
  }

  const toggleEntrySelection = (entry: Entry) => {
    selectionAnchorRef.current = entry.path
    setActiveEntry(entry)
    setSelectMode(true)
    setSelectedRowKeys((keys) =>
      keys.includes(entry.path)
        ? keys.filter((key) => key !== entry.path)
        : [...keys, entry.path],
    )
  }

  const toggleSelectMode = () => {
    if (selectMode) {
      setSelectedRowKeys([])
      selectionAnchorRef.current = null
      setSelectMode(false)
      return
    }
    setSelectMode(true)
  }

  // 移动端长按：进入多选模式（显示复选框）并选中该项，不弹桌面风格的浮动菜单。
  const selectEntryFromLongPress = (entry: Entry) => {
    setBlankMenu(null)
    setActiveEntry(entry)
    selectionAnchorRef.current = entry.path
    setSelectMode(true)
    setSelectedRowKeys((keys) => (keys.includes(entry.path) ? keys : [entry.path]))
  }

  const openBlankMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    // AI 对话和输入框需要系统原生的选择/复制/粘贴菜单。
    if (
      target.closest(
        '.dragon-chat, input, textarea, [contenteditable="true"], .dragon-list-row, .dragon-list-head, .dragon-file-card, .dragon-photo-card, .dragon-m-list-row, .dragon-m-grid-card',
      )
    ) {
      return
    }
    // 触摸长按空白处只用于滚动/多选，不弹桌面风格菜单，也不弹系统菜单。
    event.preventDefault()
    if (isTouchContextMenu(event)) return
    setContextMenu(null)
    setBlankMenu(clampMenu(event.clientX, event.clientY, 220, 300))
  }

  const openSettings = (section: SettingsSection = 'profile') => {
    setSettingsSection(section)
    if (section !== 'site') setSitePrefill(null)
    setSettingsOpen(true)
  }

  const deploySite = (entry: Entry) => {
    setSettingsSection('site')
    setSitePrefill(entry.path)
    setSettingsOpen(true)
  }

  // 桌面客户端：在新的独立窗口中打开目录（多文件夹对拷 / 多屏协同）。
  const openFolderWindow = (path: string) => {
    if (!canOpenMultiWindow()) return
    const view = viewMode === 'chat' || viewMode === 'inbox' ? 'list' : viewMode
    void openFolderInNewWindow(path, view).then((result) => {
      if (!result.ok) message.error(result.error || t('打开新窗口失败'))
    })
  }

  // 桌面客户端：以该目录为工作目录，在新的独立窗口中打开 AI 对话。
  const openChatWindow = (path: string) => {
    if (!canOpenMultiWindow()) return
    void openChatInNewWindow({ contextPath: path }).then((result) => {
      if (!result.ok) message.error(result.error || t('打开新窗口失败'))
    })
  }

  const fileMenuHandlers = {
    onOpen: openEntry,
    onOpenInNewWindow: (entry: Entry) => {
      if (entry.type === 'directory') openFolderWindow(entry.path)
    },
    ...(canShowChat
      ? {
          onOpenChatInNewWindow: (entry: Entry) => {
            if (entry.type === 'directory' && !isDevicePath(entry.path)) {
              openChatWindow(entry.path)
            }
          },
        }
      : {}),
    onPreview: setPreviewEntry,
    onOpenWith: handleOpenWith,
    onEdit: openEditor,
    onDownload: handleDownload,
    onSaveLocal: saveEntryToLocal,
    onRename: openRename,
    onMove: openMove,
    onCopy: openCopy,
    onCopyToClipboard: (entry: Entry) => copyEntries([entry], 'copy'),
    onCut: (entry: Entry) => copyEntries([entry], 'cut'),
    onShare: setShareEntry,
    onDelete: confirmDelete,
    onProperties: setDetailEntry,
    onDeploy: deploySite,
    onExtract: openExtract,
    onCompress: openCompress,
  }

  const selectionMenuHandlers = {
    onCopy: (items: Entry[]) => copyEntries(items, 'copy'),
    onCut: (items: Entry[]) => copyEntries(items, 'cut'),
    onMove: openMoveMany,
    onCopyTo: openCopyMany,
    onCompress: openCompress,
    onDelete: deleteEntries,
  }

  useEffect(() => {
    if (!contextMenu && !blankMenu) return
    const close = () => {
      setContextMenu(null)
      setBlankMenu(null)
    }
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [contextMenu, blankMenu])

  // Android 返回键：先关菜单/弹窗/预览，再退出多选，最后返回上级目录。
  // 原生层（MainActivity）通过 window.__dragonHandleBack 询问网页是否消费了本次返回。
  useEffect(() => {
    const visibleOverlay = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '.ant-modal-wrap, .ant-drawer-open, .ant-dropdown:not(.ant-dropdown-hidden), ' +
            '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-image-preview-wrap',
        ),
      ).some((element) => {
        const style = window.getComputedStyle(element)
        return style.display !== 'none' && style.visibility !== 'hidden'
      })

    const handleBack = (): string => {
      // 全屏音乐播放器：返回键最小化回迷你播放条（抽屉打开时先收起抽屉）。
      if (useMusicStore.getState().open) {
        const playlistDrawer = document.querySelector(
          '.dragon-music-playlist-drawer-root .ant-drawer-open',
        )
        if (playlistDrawer) {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }),
          )
        } else {
          useMusicStore.getState().setOpen(false)
        }
        return 'handled'
      }
      if (clipboardPanelOpen) {
        setClipboardPanelOpen(false)
        return 'handled'
      }
      if (contextMenu || blankMenu) {
        setContextMenu(null)
        setBlankMenu(null)
        return 'handled'
      }
      if (editEntry) {
        setEditEntry(null)
        return 'handled'
      }
      if (previewTarget) {
        setPreviewEntry(null)
        updateQuery((next) => next.delete('preview'))
        return 'handled'
      }
      if (shareEntry) {
        setShareEntry(null)
        return 'handled'
      }
      if (destination) {
        setDestination(null)
        return 'handled'
      }
      if (detailEntry) {
        setDetailEntry(null)
        return 'handled'
      }
      if (renameEntry) {
        setRenameEntry(null)
        return 'handled'
      }
      if (extractEntry) {
        setExtractEntry(null)
        return 'handled'
      }
      if (compressTargets) {
        setCompressTargets(null)
        return 'handled'
      }
      if (folderOpen) {
        setFolderOpen(false)
        return 'handled'
      }
      if (settingsOpen) {
        const handled = settingsBackRef.current?.()
        if (!handled) setSettingsOpen(false)
        return 'handled'
      }
      if (treeOverlayOpen) {
        setTreeOverlayOpen(false)
        return 'handled'
      }
      if (searchOpen) {
        setSearchOpen(false)
        return 'handled'
      }
      if (visibleOverlay()) {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }),
        )
        return 'handled'
      }
      if (selectMode || selectedRowKeys.length) {
        setSelectedRowKeys([])
        setSelectMode(false)
        return 'handled'
      }
      const parent = parentPath(currentPath)
      if (parent !== currentPath) {
        goTo(parent)
      }
      return 'handled'
    }

    window.__dragonHandleBack = handleBack
    return () => {
      if (window.__dragonHandleBack === handleBack) {
        delete window.__dragonHandleBack
      }
    }
  }, [
    contextMenu,
    blankMenu,
    editEntry,
    previewTarget,
    shareEntry,
    clipboardPanelOpen,
    destination,
    detailEntry,
    renameEntry,
    extractEntry,
    compressTargets,
    folderOpen,
    settingsOpen,
    treeOverlayOpen,
    searchOpen,
    selectMode,
    selectedRowKeys,
    currentPath,
    goTo,
    updateQuery,
  ])

  const shortcutContext = useRef({
    entries,
    selectedEntries,
    activeEntry,
    contextMenu,
    blankMenu,
    currentPath,
    searchActive,
    searchOpen,
    viewMode,
    gridColumns,
    modalOpen: Boolean(
      folderOpen ||
        renameEntry ||
        extractEntry ||
        compressTargets ||
        detailEntry ||
        previewTarget ||
        shareEntry ||
        destination ||
        clipboardPanelOpen,
    ),
    openEntry,
    openRename,
    confirmDelete,
    confirmBatchDelete,
    copySelection,
    paste: pasteClipboard,
    goTo,
    changeView,
    toggleTreeVisible,
    selectEntry: selectSingleEntry,
    selectRange: selectRangeTo,
    refresh,
    closeSearch: () => {
      setSearchOpen(false)
      setSearchInput('')
    },
  })
  useEffect(() => {
    shortcutContext.current = {
      entries,
      selectedEntries,
      activeEntry,
      contextMenu,
      blankMenu,
      currentPath,
      searchActive,
      searchOpen,
      viewMode,
      gridColumns,
      modalOpen: Boolean(
        folderOpen ||
          renameEntry ||
          detailEntry ||
          previewTarget ||
          shareEntry ||
          destination ||
          clipboardPanelOpen,
      ),
      openEntry,
      openRename,
      confirmDelete,
      confirmBatchDelete,
      copySelection,
      paste: pasteClipboard,
      goTo,
      changeView,
      toggleTreeVisible,
      selectEntry: selectSingleEntry,
      selectRange: selectRangeTo,
      refresh,
      closeSearch: () => {
        setSearchOpen(false)
        setSearchInput('')
      },
    }
  })

  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      const element = target as HTMLElement | null
      if (!element) return false
      const tag = element.tagName
      if (tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable) return true
      if (tag === 'INPUT') {
        const type = ((element as HTMLInputElement).type || 'text').toLowerCase()
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(type)
      }
      if (tag === 'BUTTON') return !element.classList.contains('dragon-file-name')
      return tag === 'A'
    }

    // 只有真正的文本编辑控件才阻止方向键导航；焦点在按钮/卡片上时仍可用方向键选文件。
    const isEditableTarget = (target: EventTarget | null) => {
      const element = target as HTMLElement | null
      if (!element) return false
      const tag = element.tagName
      if (tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable) return true
      if (tag === 'INPUT') {
        const type = ((element as HTMLInputElement).type || 'text').toLowerCase()
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(type)
      }
      return false
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const context = shortcutContext.current
      const target =
        context.selectedEntries.length === 1
          ? context.selectedEntries[0]
          : context.selectedEntries.length === 0 &&
              context.activeEntry &&
              context.entries.some((entry) => entry.path === context.activeEntry?.path)
            ? context.activeEntry
            : null

      if (event.key === 'Escape') {
        if (context.contextMenu || context.blankMenu) {
          event.preventDefault()
          setContextMenu(null)
          setBlankMenu(null)
          return
        }
        if (context.modalOpen || isTypingTarget(event.target)) return
        if (context.searchOpen) {
          event.preventDefault()
          context.closeSearch()
          return
        }
        if (context.selectedEntries.length) {
          event.preventDefault()
          setSelectedRowKeys([])
          setSelectMode(false)
          return
        }
        if (context.searchActive) {
          event.preventDefault()
          setActiveSearch(null)
          setSearchInput('')
          return
        }
        if (context.activeEntry) {
          event.preventDefault()
          setActiveEntry(null)
        }
        return
      }

      if (context.contextMenu || context.blankMenu) return
      if (context.modalOpen) return

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setSearchOpen(true)
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
        if (context.viewMode === 'chat' || context.viewMode === 'inbox' || isMobile || isTypingTarget(event.target)) return
        event.preventDefault()
        context.toggleTreeVisible()
        return
      }

      if (event.altKey && (event.key === '1' || event.key === '2' || event.key === '3')) {
        event.preventDefault()
        context.changeView(event.key === '1' ? 'list' : event.key === '2' ? 'grid' : 'photos')
        return
      }

      if (event.key === 'F5') {
        event.preventDefault()
        context.refresh()
        return
      }

      if (event.altKey && event.key === 'ArrowUp') {
        if (isEditableTarget(event.target)) return
        event.preventDefault()
        if (context.currentPath !== '/' && context.currentPath !== DEVICE_ROOT) {
          context.goTo(dirname(context.currentPath))
        }
        return
      }

      if (
        !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
      ) {
        if (isEditableTarget(event.target)) return
        if (context.viewMode !== 'grid' && context.viewMode !== 'list') return
        if (!context.entries.length) return
        event.preventDefault()
        const currentIndex = context.activeEntry
          ? context.entries.findIndex((entry) => entry.path === context.activeEntry?.path)
          : -1
        const columns = context.viewMode === 'grid' ? Math.max(1, context.gridColumns) : 1
        const lastIndex = context.entries.length - 1
        let nextIndex = currentIndex
        switch (event.key) {
          case 'ArrowDown':
            nextIndex = currentIndex < 0 ? 0 : currentIndex + columns
            break
          case 'ArrowUp':
            nextIndex = currentIndex < 0 ? lastIndex : currentIndex - columns
            break
          case 'ArrowRight':
            nextIndex = currentIndex < 0 ? 0 : currentIndex + 1
            break
          case 'ArrowLeft':
            nextIndex = currentIndex < 0 ? lastIndex : currentIndex - 1
            break
          case 'Home':
            nextIndex = currentIndex < 0 ? 0 : currentIndex - (currentIndex % columns)
            break
          case 'End':
            nextIndex =
              currentIndex < 0
                ? lastIndex
                : Math.min(
                    currentIndex - (currentIndex % columns) + columns - 1,
                    lastIndex,
                  )
            break
        }
        nextIndex = Math.max(0, Math.min(nextIndex, lastIndex))
        const nextEntry = context.entries[nextIndex]
        if (!nextEntry) return
        if (event.shiftKey) context.selectRange(nextEntry)
        else context.selectEntry(nextEntry)
        return
      }

      if (isTypingTarget(event.target)) return

      const clipboardItems = context.selectedEntries.length
        ? context.selectedEntries
        : target
          ? [target]
          : []

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        if (window.getSelection()?.toString().trim()) return
        if (!clipboardItems.length) return
        event.preventDefault()
        context.copySelection('copy')
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'x') {
        if (window.getSelection()?.toString().trim()) return
        if (!clipboardItems.length) return
        event.preventDefault()
        context.copySelection('cut')
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        void context.paste()
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        setSelectedRowKeys(context.entries.map((entry) => entry.path))
        return
      }

      if (event.key === 'F2') {
        if (target) {
          event.preventDefault()
          context.openRename(target)
        }
        return
      }

      if (event.key === 'Delete') {
        if (context.selectedEntries.length > 1) {
          event.preventDefault()
          context.confirmBatchDelete()
        } else if (target) {
          event.preventDefault()
          context.confirmDelete(target)
        }
        return
      }

      if (event.key === 'Enter') {
        if (target) {
          event.preventDefault()
          context.openEntry(target)
        }
        return
      }

      if (event.key === 'Backspace' && context.currentPath !== '/') {
        event.preventDefault()
        context.goTo(dirname(context.currentPath))
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const submitSearch = (term: string) => {
    if (!term) {
      setActiveSearch(null)
      return
    }
    setActiveSearch({ term, path: currentPath })
    setSearchOpen(false)
    setSelectMode(false)
  }

  const canCheckUiUpdate =
    (isAndroidDevice() &&
      (typeof window.DragonAndroid?.checkUpdates === 'function' ||
        typeof window.DragonAndroid?.checkUiUpdate === 'function')) ||
    (isDesktop() &&
      (typeof window.dragonDesktop?.checkUpdates === 'function' ||
        typeof window.dragonDesktop?.checkUiUpdate === 'function'))

  // 桌面下拉菜单与移动端底部面板共用同一套动作。
  const handleMoreAction = (key: string) => {
    switch (key) {
      case 'upload':
        openUpload()
        break
      case 'upload-folder':
        openFolderUpload()
        break
      case 'new-folder':
        openNewFolder()
        break
      case 'paste':
        void pasteClipboard()
        break
      case 'new-window':
        openFolderWindow(currentPath)
        break
      case 'play-music':
        useMusicStore.getState().playEntries(entries)
        break
      case 'sort-name':
        setSortKey('name')
        break
      case 'sort-modified':
        setSortKey('modified')
        break
      case 'sort-size':
        setSortKey('size')
        break
      case 'sort-dir':
        toggleSortAsc()
        break
      case 'refresh':
        contentRefetch()
        break
      case 'theme':
        toggleTheme()
        break
      case 'select':
        toggleSelectMode()
        break
      case 'settings':
        openSettings()
        break
      case 'logout':
        useMusicStore.getState().stop()
        if (isAndroidDevice()) {
          skipAuthRedirectRef.current = true
          navigate('/_device')
        }
        logout()
        break
      case 'source-device':
        goTo(useFilesStore.getState().lastDevicePath)
        break
      case 'source-cloud':
        if (loggedIn) goTo(useFilesStore.getState().lastCloudPath)
        else navigate('/_login')
        break
      case 'remote':
        goTo(REMOTE_ROOT)
        break
      case 'remote-cloud':
        goTo(loggedIn ? useFilesStore.getState().lastCloudPath : '/')
        break
      case 'ui-update':
        window.dispatchEvent(new Event('dragon:check-updates'))
        break
      default:
        break
    }
  }

  const moreMenu: MenuProps = {
    items: [
      {
        key: 'upload',
        icon: <Upload size={14} />,
        label: t('上传文件'),
        disabled: !canUpload,
      },
      {
        key: 'upload-folder',
        icon: <FolderUp size={14} />,
        label: t('上传文件夹'),
        disabled: !canUpload,
      },
      {
        key: 'new-folder',
        icon: <FolderPlus size={14} />,
        label: t('新建文件夹'),
        disabled: !canUpload,
      },
      {
        key: 'paste',
        icon: <ClipboardPaste size={14} />,
        label: clipboardEntries.length
          ? t('粘贴（{{count}} 项）', { count: clipboardEntries.length })
          : t('粘贴'),
        disabled: !canUpload || clipboardEntries.length === 0,
      },
      ...(canOpenMultiWindow() && viewMode !== 'chat' && viewMode !== 'inbox'
        ? [
            {
              key: 'new-window',
              icon: <AppWindow size={14} />,
              label: t('在新窗口打开当前目录'),
            },
          ]
        : []),
      ...(audioEntries.length
        ? [
            {
              key: 'play-music',
              icon: <Music size={14} />,
              label: t('播放全部音乐（{{count}}）', { count: audioEntries.length }),
            },
          ]
        : []),
      ...(loggedIn
        ? [
            {
              key: 'remote',
              icon: <Share2 size={14} />,
              label: remoteMode ? t('远程设备（当前）') : t('远程设备'),
            },
            ...(remoteMode
              ? [
                  {
                    key: 'remote-cloud',
                    icon: <Cloud size={14} />,
                    label: t('返回云盘'),
                  },
                ]
              : []),
          ]
        : []),
      ...(isLocalDevice()
        ? [
            {
              key: 'source-device',
              icon: isDesktopLocalDevice() ? <HardDrive size={14} /> : <Smartphone size={14} />,
              label: isDesktopLocalDevice()
                ? (deviceMode ? t('此电脑（当前）') : t('此电脑'))
                : (deviceMode ? t('本机存储（当前）') : t('本机存储')),
              disabled: deviceMode,
            },
            {
              key: 'source-cloud',
              icon: <Cloud size={14} />,
              label: loggedIn
                ? (deviceMode ? t('云盘') : t('云盘（当前）'))
                : t('登录云盘'),
              disabled: !deviceMode && loggedIn,
            },
          ]
        : []),
      { type: 'divider' },
      {
        key: 'sort',
        label: t('排序'),
        children: [
          { key: 'sort-name', label: `${t('名称')}${sortKey === 'name' ? ' ✓' : ''}` },
          {
            key: 'sort-modified',
            label: `${t('修改时间')}${sortKey === 'modified' ? ' ✓' : ''}`,
          },
          { key: 'sort-size', label: `${t('大小')}${sortKey === 'size' ? ' ✓' : ''}` },
          { type: 'divider' },
          {
            key: 'sort-dir',
            label: sortAsc ? t('当前升序，点击改为降序') : t('当前降序，点击改为升序'),
          },
        ],
      },
      {
        key: 'refresh',
        icon: <RefreshCw size={14} />,
        label: t('刷新'),
      },
      {
        key: 'theme',
        icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        label: theme === 'dark' ? t('浅色主题') : t('深色主题'),
      },
      ...(!searchActive
        ? [
            {
              key: 'select',
              icon: <CheckSquare size={14} />,
              label: selectMode ? t('退出多选') : t('多选'),
            },
          ]
        : []),
      ...(canCheckUiUpdate
        ? [
            {
              key: 'ui-update',
              icon: <RefreshCw size={14} />,
              label: t('检查更新'),
            },
          ]
        : []),
      { type: 'divider' },
      ...(loggedIn
        ? [
            {
              key: 'quota',
              icon: <HardDrive size={14} />,
              label: deviceMode
                ? t('本机存储 · 不计入云盘配额')
                : quota
                  ? t('存储 {{used}} / {{total}}', {
                    used: formatBytes(quota.used),
                    total: formatBytes(quota.total),
                  })
                  : t('正在读取配额…'),
              disabled: true,
            },
            {
              key: 'account',
              icon: <User size={14} />,
              label: username ? t('账号：{{name}}', { name: username }) : t('账号'),
              disabled: true,
            },
            {
              key: 'settings',
              icon: <Settings size={14} />,
              label: t('设置'),
            },
            {
              key: 'logout',
              icon: <LogOut size={14} />,
              label: t('退出登录'),
            },
          ]
        : []),
    ],
    onClick: ({ key }) => handleMoreAction(key),
  }

  // 桌面端右键「查看」子菜单：列表 / 网格 / 照片墙。
  const viewSubmenu: NonNullable<MenuProps['items']>[number] = {
    key: 'view',
    label: t('查看'),
    popupClassName: 'dragon-view-submenu',
    children: [
      ...FILE_VIEW_ORDER.map((mode) => ({
        key: `view-${mode}`,
        icon: VIEW_META[mode].icon,
        label: `${t(VIEW_META[mode].label)}${viewMode === mode ? ' ✓' : ''}`,
      })),
      ...(!isMobile && !embed
        ? [
            { type: 'divider' as const },
            {
              key: 'toggle-tree',
              icon: <PanelLeft size={16} />,
              label: `${t('显示目录树')}${treeVisible ? ' ✓' : ''}`,
            },
          ]
        : []),
    ],
  }

  const blankMenuItems: MenuProps['items'] = [
    { key: 'upload', icon: <Upload size={14} />, label: t('上传文件'), disabled: !canUpload },
    {
      key: 'upload-folder',
      icon: <FolderUp size={14} />,
      label: t('上传文件夹'),
      disabled: !canUpload,
    },
    {
      key: 'new-folder',
      icon: <FolderPlus size={14} />,
      label: t('新建文件夹'),
      disabled: !canUpload,
    },
    {
      key: 'paste',
      icon: <ClipboardPaste size={14} />,
      label: clipboardEntries.length
        ? t('粘贴（{{count}} 项）', { count: clipboardEntries.length })
        : t('粘贴'),
      disabled: !canUpload || clipboardEntries.length === 0,
    },
    ...(canOpenMultiWindow()
      ? [
          {
            key: 'new-window',
            icon: <AppWindow size={14} />,
            label: t('在新窗口打开当前目录'),
          },
        ]
      : []),
    { type: 'divider' },
    viewSubmenu,
    { key: 'refresh', icon: <RefreshCw size={14} />, label: t('刷新') },
  ]

  const onBlankMenuClick: MenuProps['onClick'] = ({ key }) => {
    setBlankMenu(null)
    if (key === 'upload') openUpload()
    else if (key === 'upload-folder') openFolderUpload()
    else if (key === 'new-folder') openNewFolder()
    else if (key === 'paste') void pasteClipboard()
    else if (key === 'new-window') openFolderWindow(currentPath)
    else if (key === 'refresh') contentRefetch()
    else if (key === 'toggle-tree') toggleTreeVisible()
    else if (key.startsWith('view-')) changeView(key.slice(5) as ViewMode)
  }

  const renderContent = () => {
    if (contentError) {
      return (
        <div className="dragon-state">
          <Result
            status="error"
            title={searchActive ? t('搜索失败') : t('目录加载失败')}
            subTitle={
              contentErrorMessage instanceof Error
                ? contentErrorMessage.message
                : String(contentErrorMessage)
            }
            extra={
              <Button type="primary" onClick={contentRefetch}>
                {t('重试')}
              </Button>
            }
          />
        </div>
      )
    }

    if (contentLoading) {
      return (
        <div className="dragon-state dragon-state-loading">
          <Skeleton active paragraph={{ rows: 8 }} />
        </div>
      )
    }

    // Windows「此电脑」：只展示本地磁盘卡片。
    if (
      isDesktopLocalDevice() &&
      currentPath === DEVICE_ROOT &&
      !searchActive &&
      viewMode !== 'chat' &&
      viewMode !== 'inbox'
    ) {
      return <LocalRootPanel entries={entries} onOpen={openEntry} />
    }

    if (!entries.length) {
      return (
        <div className="dragon-state">
          {searchActive ? (
            <Empty
              description={t('没有找到匹配「{{term}}」的文件', {
                term: effectiveSearch?.term ?? '',
              })}
            >
              <Button
                onClick={() => {
                  setActiveSearch(null)
                  setSearchInput('')
                }}
              >
                {t('退出搜索')}
              </Button>
            </Empty>
          ) : (
            <Empty description={t('这个文件夹是空的')}>
              {canUpload && (
                <Button type="primary" icon={<Upload size={16} />} onClick={openUpload}>
                  {t('上传文件')}
                </Button>
              )}
            </Empty>
          )}
        </div>
      )
    }

    if (viewMode === 'photos') {
      return (
        <PhotoWall
          entries={entries}
          activePath={activeEntry?.path}
          selectMode={selectMode}
          selectedKeys={selectedRowKeys}
          onToggleSelect={toggleEntrySelection}
          onOpen={openEntry}
          openOnDoubleClick={doubleClickOpen}
          onActivate={selectSingleEntry}
          onLongPress={selectEntryFromLongPress}
          onContextMenu={openContextMenu}
          onRefresh={pullToRefresh}
          onDragStartItems={handleGridDragStart}
          isPointerDragItems={isCloudDragOutItems}
          onPointerDragOut={(items) => {
            beginDragOut(items)
          }}
          onPointerDragOutCancel={() => {
            void window.dragonDesktop?.cancelDragOut?.()
          }}
          onDropEntries={(items, folder, mode) => {
            void transferEntriesTo(items, folder.path, mode, folder)
          }}
          onDropToPath={(items, targetPath, mode) => {
            void transferEntriesTo(items, targetPath, mode)
          }}
          onDropFiles={(files, folder, copy) => {
            void handleDroppedFiles(files, folder, copy)
          }}
          canDropFiles={(folder) => can('upload', folder)}
        />
      )
    }

    if (isMobile) {
      if (viewMode === 'grid') {
        return (
          <MobileFileGrid
            entries={entries}
            activePath={activeEntry?.path}
            selectMode={selectMode}
            selectedKeys={selectedRowKeys}
            onToggleSelect={toggleEntrySelection}
            onOpen={openEntry}
            openOnDoubleClick={doubleClickOpen}
            onActivate={selectSingleEntry}
            onLongPress={selectEntryFromLongPress}
            onContextMenu={openContextMenu}
            onRefresh={pullToRefresh}
          />
        )
      }
      return (
        <MobileFileList
          entries={entries}
          selectedKeys={selectedRowKeys}
          selectMode={selectMode}
          onSelectKeys={setSelectedRowKeys}
          onOpen={openEntry}
          openOnDoubleClick={doubleClickOpen}
          onActivate={selectSingleEntry}
          onLongPress={selectEntryFromLongPress}
          onContextMenu={openContextMenu}
          onRefresh={pullToRefresh}
        />
      )
    }

    if (viewMode === 'grid') {
      return (
        <VirtualFileGrid
          entries={entries}
          activePath={activeEntry?.path}
          selectMode={selectMode}
          selectedKeys={selectedRowKeys}
          onToggleSelect={toggleGridSelection}
          onSelectKeys={setSelectedRowKeys}
          onClearSelection={() => {
            setSelectedRowKeys([])
            setSelectMode(false)
            selectionAnchorRef.current = null
          }}
          onActivate={selectSingleEntry}
          onRangeSelect={selectRangeTo}
          openOnDoubleClick={doubleClickOpen}
          onOpen={openEntry}
          onContextMenu={openGridContextMenu}
          onColumnsChange={setGridColumns}
          onDragStartItems={handleGridDragStart}
          isPointerDragItems={isCloudDragOutItems}
          onPointerDragOut={(items) => {
            beginDragOut(items)
          }}
          onPointerDragOutCancel={() => {
            void window.dragonDesktop?.cancelDragOut?.()
          }}
          onDropEntries={(items, folder, mode) => {
            void transferEntriesTo(items, folder.path, mode, folder)
          }}
          onDropToPath={(items, targetPath, mode) => {
            void transferEntriesTo(items, targetPath, mode)
          }}
          onDropFiles={(files, folder, copy) => {
            void handleDroppedFiles(files, folder, copy)
          }}
          renderActions={(entry) => (
            <FileActions
              className="dragon-card-action"
              entry={entry}
              {...fileMenuHandlers}
              selection={{ entries: selectedEntries, handlers: selectionMenuHandlers }}
            />
          )}
        />
      )
    }

    return (
      <DesktopFileList
        entries={entries}
        activePath={activeEntry?.path}
        selectMode={selectMode}
        selectedKeys={selectedRowKeys}
        onSelectKeys={setSelectedRowKeys}
        onToggleSelect={toggleEntrySelection}
        onActivate={selectSingleEntry}
        onRangeSelect={selectRangeTo}
        openOnDoubleClick={doubleClickOpen}
        onOpen={openEntry}
        onContextMenu={openContextMenu}
        renderActions={(entry) => (
          <FileActions className="dragon-row-action" entry={entry} {...fileMenuHandlers} />
        )}
        searchActive={searchActive}
        sortKey={sortKey}
        sortAsc={sortAsc}
        onSort={(key: SortKey) => {
          if (key === sortKey) toggleSortAsc()
          else setSortKey(key)
        }}
        onDragStartItems={handleGridDragStart}
        isPointerDragItems={isCloudDragOutItems}
        onPointerDragOut={(items) => {
          beginDragOut(items)
        }}
        onPointerDragOutCancel={() => {
          void window.dragonDesktop?.cancelDragOut?.()
        }}
        onDropEntries={(items, folder, mode) => {
          void transferEntriesTo(items, folder.path, mode, folder)
        }}
        onDropToPath={(items, targetPath, mode) => {
          void transferEntriesTo(items, targetPath, mode)
        }}
        onDropFiles={(files, folder, copy) => {
          void handleDroppedFiles(files, folder, copy)
        }}
      />
    )
  }

  const closeTreeOverlay = () => setTreeOverlayOpen(false)
  const openInboxFromSidebar = (threadId?: string | null) => {
    closeTreeOverlay()
    openInboxThread(threadId)
  }
  const sidebarThreadTitle = (thread: (typeof inboxThreads)[number]) => {
    if (thread.title) return thread.title
    if (thread.type === 'direct') {
      const peer = (thread.participants || []).find((item) => item.username !== username)
      if (peer) return peer.username
    }
    if (thread.type === 'system') return t('系统通知')
    if (thread.type === 'assistant') return t('AI 对话')
    if (thread.type === 'task') return t('任务')
    return t('会话')
  }

  const treeSidebar = (
    <aside className="dragon-tree">
      <div className="dragon-tree-head">
        <span className="dragon-brand-mark">
          {remoteMode ? <Share2 size={14} /> : deviceMode ? <HardDrive size={14} /> : 'D'}
        </span>
        <span className="dragon-tree-brand">
          {remoteMode
            ? t('远程设备')
            : deviceMode
              ? (isDesktopLocalDevice() ? t('此电脑') : t('本机存储'))
              : t('Dragon 云盘')}
        </span>
        {isMobile && (
          <button
            type="button"
            className="dragon-tree-close"
            aria-label={t('关闭')}
            onClick={() => setTreeOverlayOpen(false)}
          >
            <X size={16} />
          </button>
        )}
      </div>
      <DirectoryTree
        currentPath={currentPath}
        onNavigate={goTo}
        onDropEntries={(items, destination, mode) => {
          void transferEntriesTo(items, destination.path, mode, destination)
        }}
        onDropFiles={(files, destination, copy) => {
          void handleDroppedFiles(files, destination, copy)
        }}
        onTreeDragOver={() => setDragActive(false)}
        isNativeDrag={() => nativeDragRef.current}
        onContextMenu={openTreeContextMenu}
      />
      {loggedIn && (
        <div className="dragon-tree-inbox">
          <button
            type="button"
            className="dragon-tree-inbox-head"
            onClick={() => openInboxFromSidebar()}
          >
            <Bell size={13} aria-hidden />
            <span>{t('消息')}</span>
            {inboxUnread > 0 && (
              <span className="dragon-tree-inbox-count">
                {inboxUnread > 99 ? '99+' : inboxUnread}
              </span>
            )}
            <ChevronRight size={13} aria-hidden className="dragon-tree-inbox-more" />
          </button>
          {inboxThreads.length === 0 ? (
            <div className="dragon-tree-inbox-empty">{t('暂无消息')}</div>
          ) : (
            <div className="dragon-tree-inbox-list">
              {inboxThreads.slice(0, 5).map((thread) => (
                <button
                  type="button"
                  key={thread.id}
                  className={`dragon-tree-inbox-item${thread.unread_count > 0 ? ' unread' : ''}`}
                  onClick={() => openInboxFromSidebar(thread.id)}
                >
                  <span className="dragon-tree-inbox-top">
                    <span className="dragon-tree-inbox-title">{sidebarThreadTitle(thread)}</span>
                    {thread.unread_count > 0 && (
                      <span className="dragon-tree-inbox-dot">
                        {thread.unread_count > 99 ? '99+' : thread.unread_count}
                      </span>
                    )}
                  </span>
                  <span className="dragon-tree-inbox-preview">
                    {thread.last_message?.body || t('暂无消息')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="dragon-tree-foot">
        {!deviceMode && (
          <div className="dragon-tree-quota">
            <div className="dragon-tree-quota-line">
              <HardDrive size={13} />
              <span>
                {quota
                  ? `${formatBytes(quota.used)} / ${formatBytes(quota.total)}`
                  : t('正在读取配额…')}
              </span>
            </div>
            <div className="dragon-tree-quota-bar">
              <span style={{ width: `${quotaPercent}%` }} />
            </div>
          </div>
        )}
        <div className="dragon-tree-actions">
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label={t('设置')}
            onClick={() => openSettings()}
          >
            <Settings size={15} />
          </button>
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label={theme === 'dark' ? t('切换浅色主题') : t('切换深色主题')}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <span className="dragon-tree-user" title={username || ''}>
            {username || t('未登录')}
          </span>
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label={t('退出登录')}
            onClick={() => {
              useMusicStore.getState().stop()
              logout()
            }}
          >
            <LogOut size={15} />
          </button>
        </div>
      </div>
    </aside>
  )

  const showTree = !moduleView && !isMobile && !embed && treeVisible
  const pathBar = (
    <PathBar
      currentPath={currentPath}
      onNavigate={goTo}
      isMobile={isMobile}
      homePath={remoteMode ? REMOTE_ROOT : deviceMode ? DEVICE_ROOT : '/'}
      onOpenP2PSettings={() => openSettings('p2p')}
      resolvePathInput={isDesktopLocalDevice() ? localVirtualPathFromInput : undefined}
      searchOpen={searchOpen}
      onSearchOpenChange={setSearchOpen}
      searchInput={searchInput}
      searchActive={chatMode ? Boolean(searchInput.trim()) : searchActive}
      searchLoading={chatMode ? false : searchQuery.isFetching}
      onSearchInput={(value) => {
        setSearchInput(value)
        if (chatMode) {
          if (!value.trim()) setChatSearchInfo({ count: 0, index: -1 })
          return
        }
        if (!value) setActiveSearch(null)
      }}
      onSearchSubmit={(term) => {
        if (chatMode) {
          if (term) chatSearchApiRef.current?.next()
          return
        }
        submitSearch(term)
      }}
      searchPlaceholder={chatMode ? t('搜索当前会话…') : undefined}
      searchResultText={
        chatMode && searchInput.trim()
          ? chatSearchInfo.count > 0
            ? `${chatSearchInfo.index + 1}/${chatSearchInfo.count}`
            : t('无匹配')
          : undefined
      }
      onSearchPrev={chatMode ? () => chatSearchApiRef.current?.prev() : undefined}
      onSearchNext={chatMode ? () => chatSearchApiRef.current?.next() : undefined}
      viewMode={viewMode}
      onViewMode={changeView}
      showChat={canShowChat}
      selectMode={selectMode}
      onToggleSelectMode={toggleSelectMode}
      moreMenu={moreMenu}
      onMoreClick={() => setMobileMoreOpen(true)}
      treeAvailable={!moduleView && !isMobile}
      treeVisible={embed ? treeOverlayOpen : showTree}
      onToggleTree={() => {
        if (embed) setTreeOverlayOpen(true)
        else toggleTreeVisible()
      }}
      statusText={statusText}
    />
  )

  return (
    <div
      ref={appRootRef}
      className={`dragon-app${embed ? ' embed' : ''}${showMobileNav ? ' with-mobile-nav' : ''}`}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragActive(false)
      }}
      onDrop={onDrop}
    >
      {embed ? (
        <>
          <div
            className="dragon-embed-hotzone"
            onMouseEnter={() => setEmbedBarVisible(true)}
            onClick={() => setEmbedBarVisible((value) => !value)}
          />
          <div
            className={`dragon-embed-bar${embedBarVisible ? ' visible' : ''}`}
            onMouseLeave={() => {
              if (!searchOpen && !treeOverlayOpen) setEmbedBarVisible(false)
            }}
          >
            {pathBar}
          </div>
        </>
      ) : (
        pathBar
      )}

      <div className="dragon-main">
        {showTree && treeSidebar}
        <div className="dragon-file-area" onContextMenu={openBlankMenu}>
          {!remoteMode && offline && !(data?.serverOffline && currentPath === '/') && (
            <div className="dragon-offline-banner">
              <span>{t('离线，显示上次缓存的内容')}</span>
              <Button size="small" type="text" onClick={contentRefetch}>
                {t('重试')}
              </Button>
            </div>
          )}
          {data?.serverOffline && currentPath === '/' && (
            <div className="dragon-offline-banner">
              <span>{t('云盘暂时不可用，可浏览本机存储')}</span>
              <Button size="small" type="text" onClick={contentRefetch}>
                {t('重试')}
              </Button>
            </div>
          )}
          {!moduleView && renderContent()}
          {loggedIn && inboxMounted && (
            <div className="dragon-inbox-keepalive" hidden={!inboxMode}>
              <InboxApp />
            </div>
          )}
          {loggedIn && canShowChat && chatMounted && (
            <div className="dragon-chat-keepalive" hidden={viewMode !== 'chat'}>
              <ChatApp
                hideHeader
                active={viewMode === 'chat'}
                contextPath={currentPath}
                clientTarget={
                  deviceMode ? 'local' : remoteMode ? remoteDeviceId || null : null
                }
                clientDir={deviceMode ? localClientDir : remoteMode ? remoteClientDir : null}
                onOpenDirectory={goTo}
                onOpenInFiles={(path) => {
                  goTo(path)
                  changeView(isMobile ? 'grid' : 'list')
                }}
                onShowConversation={showConversationInChat}
                searchTerm={chatMode ? searchInput : ''}
                searchApiRef={chatSearchApiRef}
                onSearchInfo={setChatSearchInfo}
              />
            </div>
          )}
        </div>
      </div>

      {showMobileNav && (
        <MobileViewNav
          viewMode={viewMode}
          fileView={mobileView}
          onChange={changeView}
          showChat={canShowChat}
        />
      )}

      {showMobileClipboardHandle && (
        <button
          type="button"
          className="dragon-clipboard-handle"
          aria-label={t('剪贴板（{{count}} 项）', { count: clipboardEntries.length })}
          title={t('剪贴板（{{count}} 项）', { count: clipboardEntries.length })}
          onClick={() => setClipboardPanelOpen(true)}
        >
          <ChevronLeft size={16} aria-hidden />
          <span className="dragon-clipboard-handle-count">{clipboardEntries.length}</span>
        </button>
      )}

      {isMobile && !embed && !moduleView && !treeOverlayOpen && (
        <SidebarHandle unread={inboxUnread} onOpen={() => setTreeOverlayOpen(true)} />
      )}

      {isMobile && (
        <Drawer
          open={showMobileClipboardHandle && clipboardPanelOpen}
          onClose={() => setClipboardPanelOpen(false)}
          placement="right"
          width="min(320px, 86vw)"
          closable={false}
          rootClassName="dragon-clipboard-drawer"
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}
        >
          <div
            className={`dragon-clipboard-panel${clipboardMode === 'cut' ? ' cut' : ''}`}
          >
            <div className="dragon-clipboard-panel-head">
              <div className="dragon-clipboard-panel-heading">
                <div className="dragon-clipboard-panel-title">
                  {clipboardMode === 'cut'
                    ? t('已剪切 {{count}} 项', { count: clipboardEntries.length })
                    : t('已复制 {{count}} 项', { count: clipboardEntries.length })}
                </div>
                <div className="dragon-clipboard-panel-sub">
                  {t('选择要在当前目录粘贴的内容')}
                </div>
              </div>
              <button
                type="button"
                className="dragon-clipboard-panel-close"
                aria-label={t('关闭')}
                onClick={() => setClipboardPanelOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="dragon-clipboard-panel-list">
              {clipboardEntries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="dragon-clipboard-panel-item"
                  disabled={!canUpload}
                  title={`${entry.path} → ${currentPath}`}
                  onClick={() => pasteClipboardItem(entry)}
                >
                  <ClipboardPaste size={15} />
                  <span>{t('粘贴“{{name}}”', { name: entry.name })}</span>
                </button>
              ))}
            </div>
            <div className="dragon-clipboard-panel-foot">
              {clipboardEntries.length > 1 && (
                <Button
                  type="primary"
                  block
                  icon={<ClipboardPaste size={14} />}
                  disabled={!canUpload}
                  onClick={pasteAllClipboard}
                >
                  {t('全部粘贴（{{count}} 项）', { count: clipboardEntries.length })}
                </Button>
              )}
              <Button
                block
                icon={<X size={14} />}
                onClick={() => {
                  clearClipboard()
                  setClipboardPanelOpen(false)
                }}
              >
                {t('清空剪贴板')}
              </Button>
            </div>
          </div>
        </Drawer>
      )}

      {selectedEntries.length > 0 && !contextMenu && !blankMenu && (
        <div className="dragon-selection-bar">
          <span className="dragon-selection-count">
            {t('已选 {{count}} 项', { count: selectedEntries.length })}
          </span>
          <Button
            size="small"
            icon={<Copy size={14} />}
            onClick={() => copySelection('copy')}
          >
            {t('复制')}
          </Button>
          <Button
            size="small"
            icon={<Scissors size={14} />}
            onClick={() => copySelection('cut')}
          >
            {t('剪切')}
          </Button>
          {clipboardEntries.length > 0 && (
            <Button
              size="small"
              icon={<ClipboardPaste size={14} />}
              disabled={!canUpload}
              onClick={() => void pasteClipboard()}
            >
              {t('粘贴')}
            </Button>
          )}
          {selectedEntries.every(
            (entry) => !isDevicePath(entry.path) && can('download', entry),
          ) && (
            <Button
              size="small"
              icon={<Archive size={14} />}
              onClick={() => openCompress(selectedEntries)}
            >
              {t('压缩')}
            </Button>
          )}
          {selectedEntries.length > 0 && (
            <Button
              size="small"
              icon={<MoreHorizontal size={14} />}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                openSelectionMenu(selectedEntries, rect.left, rect.top)
              }}
            >
              {t('更多')}
            </Button>
          )}
          <Button
            danger
            size="small"
            icon={<Trash2 size={14} />}
            disabled={!canDeleteSelection}
            onClick={confirmBatchDelete}
          >
            {t('删除')}
          </Button>
          <Button
            size="small"
            icon={<X size={14} />}
            onClick={() => {
              setSelectedRowKeys([])
              setSelectMode(false)
            }}
          >
            {t('取消')}
          </Button>
        </div>
      )}

      <input ref={fileInputRef} type="file" multiple hidden onChange={onFileInputChange} />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        hidden
        {...directoryInputProps}
        onChange={onFileInputChange}
      />

      <Modal
        open={extractEntry !== null}
        title={t('解压「{{name}}」', { name: extractEntry?.name ?? '' })}
        okText={t('解压')}
        cancelText={t('取消')}
        onOk={handleExtract}
        onCancel={() => setExtractEntry(null)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ color: 'var(--dragon-muted, #888)' }}>
            {t('解压到：')}{currentPath}
          </div>
          <Input
            value={extractName}
            onChange={(event) => setExtractName(event.target.value)}
            placeholder={t('解压后的文件夹名称')}
            autoFocus
            onPressEnter={handleExtract}
          />
          <Input.Password
            value={extractPassword}
            onChange={(event) => setExtractPassword(event.target.value)}
            placeholder={t('压缩包密码（没有密码可留空）')}
          />
        </div>
      </Modal>

      <Modal
        open={compressTargets !== null}
        title={t('压缩 {{count}} 项', { count: compressTargets?.length ?? 0 })}
        okText={t('压缩')}
        cancelText={t('取消')}
        onOk={handleCompress}
        onCancel={() => setCompressTargets(null)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{ color: 'var(--dragon-muted, #888)', wordBreak: 'break-all' }}
            title={compressTargets?.map((entry) => entry.name).join('、')}
          >
            {compressTargets?.map((entry) => entry.name).join('、')}
          </div>
          <Input
            value={compressName}
            onChange={(event) => setCompressName(event.target.value)}
            placeholder={t('压缩包名称')}
            autoFocus
            onPressEnter={handleCompress}
          />
          <Select
            value={compressFormat}
            onChange={(value) => changeCompressFormat(value as ArchiveFormat)}
            options={[
              { value: 'zip', label: t('ZIP（兼容性最好）') },
              { value: '7z', label: t('7Z（压缩率更高）') },
            ]}
          />
          {compressFormat === '7z' && (
            <Input.Password
              value={compressPassword}
              onChange={(event) => setCompressPassword(event.target.value)}
              placeholder={t('密码（可选）')}
            />
          )}
        </div>
      </Modal>

      <Modal
        open={folderOpen}
        title={t('新建文件夹')}
        okText={t('创建')}
        cancelText={t('取消')}
        confirmLoading={busy}
        onOk={handleCreateFolder}
        onCancel={() => setFolderOpen(false)}
      >
        <Input
          value={folderName}
          onChange={(event) => setFolderName(event.target.value)}
          placeholder={t('文件夹名称')}
          autoFocus
          onPressEnter={handleCreateFolder}
        />
      </Modal>

      <Modal
        open={renameEntry !== null}
        title={t('重命名')}
        okText={t('保存')}
        cancelText={t('取消')}
        confirmLoading={busy}
        onOk={handleRename}
        onCancel={() => setRenameEntry(null)}
      >
        <Input
          value={renameName}
          onChange={(event) => setRenameName(event.target.value)}
          placeholder={t('新名称')}
          autoFocus
          onPressEnter={handleRename}
        />
      </Modal>

      <Drawer
        open={detailEntry !== null}
        title={t('属性')}
        width={420}
        onClose={() => setDetailEntry(null)}
      >
        {detailEntry && (
          <Descriptions
            column={1}
            size="small"
            items={[
              { key: 'name', label: t('名称'), children: detailEntry.name },
              { key: 'path', label: t('路径'), children: detailEntry.path },
              { key: 'type', label: t('类型'), children: typeLabel(detailEntry) },
              {
                key: 'size',
                label: t('大小'),
                children: detailEntry.type === 'directory' ? '—' : formatBytes(detailEntry.size),
              },
              {
                key: 'created',
                label: t('创建时间'),
                children: formatDate(detailEntry.created),
              },
              {
                key: 'modified',
                label: t('修改时间'),
                children: formatDate(detailEntry.modified),
              },
              {
                key: 'readonly',
                label: t('只读'),
                children: detailEntry.readonly ? t('是') : t('否'),
              },
              {
                key: 'limits',
                label: t('权限'),
                children: detailEntry.limits.length
                  ? detailEntry.limits.join(t('、'))
                  : t('无'),
              },
            ]}
          />
        )}
      </Drawer>

      {contextMenu && (() => {
        const menu = contextMenu.entries.length > 1
          ? buildSelectionMenu(contextMenu.entries, selectionMenuHandlers)
          : buildFileMenu(contextMenu.entry, fileMenuHandlers, {
            openWith: contextOpenWith,
          })
        const menuItems = [...menu.items, { type: 'divider' as const }, viewSubmenu]
        return (
          <>
            <div
              className="dragon-context-backdrop"
              onMouseDown={() => setContextMenu(null)}
              onContextMenu={(event) => event.preventDefault()}
            />
            <FloatingMenu
              x={contextMenu.x}
              y={contextMenu.y}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <Menu
                autoFocus
                selectable={false}
                items={menuItems}
                onClick={(info) => {
                  if (info.key === 'toggle-tree') toggleTreeVisible()
                  else if (info.key.startsWith('view-')) changeView(info.key.slice(5) as ViewMode)
                  else menu.onClick(info)
                  setContextMenu(null)
                }}
              />
            </FloatingMenu>
          </>
        )
      })()}

      {blankMenu && (
        <>
          <div
            className="dragon-context-backdrop"
            onMouseDown={() => setBlankMenu(null)}
            onContextMenu={(event) => event.preventDefault()}
          />
          <FloatingMenu
            x={blankMenu.x}
            y={blankMenu.y}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <Menu
              autoFocus
              selectable={false}
              items={blankMenuItems}
              onClick={onBlankMenuClick}
            />
          </FloatingMenu>
        </>
      )}

      {isMobile && (
        <Drawer
          placement="left"
          width={280}
          open={treeOverlayOpen}
          closable={false}
          onClose={() => setTreeOverlayOpen(false)}
          rootClassName="dragon-tree-drawer"
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}
        >
          {treeSidebar}
        </Drawer>
      )}

      {embed && !isMobile && treeOverlayOpen && (
        <>
          <div
            className="dragon-tree-overlay-backdrop"
            onMouseDown={() => setTreeOverlayOpen(false)}
          />
          <div
            className="dragon-tree-overlay"
            onMouseDown={(event) => event.stopPropagation()}
          >
            {treeSidebar}
          </div>
        </>
      )}

      <Suspense fallback={null}>
        {previewTarget && isVideoPreview(previewTarget) && (
          <VideoViewer
            entry={previewTarget}
            entries={entries}
            onSelect={setPreviewEntry}
            onDeleted={refresh}
            onPipChange={setViewerPipActive}
            onClose={closePreview}
          />
        )}
        {previewTarget && isLightboxMedia(previewTarget) && (
          <MediaLightbox
            entry={previewTarget}
            entries={entries}
            onSelect={setPreviewEntry}
            onClose={closePreview}
          />
        )}
        {previewTarget &&
          !isVideoPreview(previewTarget) &&
          !isLightboxMedia(previewTarget) && (
            <DocumentViewer
              key={previewTarget.path}
              entry={previewTarget}
              onClose={closePreview}
              onEdit={openEditor}
              onExtract={canUpload ? handleExtractFromPreview : undefined}
            />
          )}

        {editEntry && (
          <TextEditor
            entry={editEntry}
            onClose={() => setEditEntry(null)}
            onSaved={refresh}
          />
        )}

        {shareEntry && <ShareDialog entry={shareEntry} onClose={() => setShareEntry(null)} />}

        {destination && (() => {
          const primaryPath = destination.entries[0]?.path ?? ''
          const remoteParsed = isRemotePath(primaryPath) ? parseRemotePath(primaryPath) : null
          // 远程条目允许浏览「远程设备」根，从而跨共享目录/跨设备移动复制。
          const remoteRoot = remoteParsed?.deviceId ? REMOTE_ROOT : undefined
          return (
            <DestinationModal
              entries={destination.entries}
              mode={destination.mode}
              rootPath={remoteRoot ?? (!loggedIn ? DEVICE_ROOT : undefined)}
              rootLabel={remoteRoot ? t('远程设备') : undefined}
              onCancel={() => setDestination(null)}
              onConfirm={handleDestination}
            />
          )
        })()}
      </Suspense>

      {dragActive && (
        <div className="dragon-drop-overlay">
          <div className="dragon-drop-overlay-box">
            {t('松开以上传到「{{path}}」', { path: currentPath })}
          </div>
        </div>
      )}

      <Modal
        open={Boolean(apkTask)}
        title={t('下载安装包')}
        footer={null}
        closable={false}
        maskClosable={false}
        keyboard={false}
      >
        <div className="dragon-transfer-body">
          <div className="dragon-transfer-name" title={apkTask?.name}>
            {apkTask?.name}
          </div>
          <Progress percent={apkTask?.percent ?? 0} status="active" />
          <div className="dragon-transfer-name">{t('下载完成后会自动打开系统安装器')}</div>
        </div>
      </Modal>

      <Modal
        open={Boolean(openWithTask)}
        title={t('正在准备文件…')}
        footer={null}
        closable={false}
        maskClosable={false}
        keyboard={false}
      >
        <div className="dragon-transfer-body">
          <div className="dragon-transfer-name" title={openWithTask?.name}>
            {openWithTask?.name}
          </div>
          <Progress percent={openWithTask?.percent ?? 0} status="active" />
          {typeof window.dragonDesktop?.cancelOpenWith === 'function' && (
            <div className="dragon-transfer-actions">
              <Button
                size="small"
                onClick={() => {
                  void window.dragonDesktop?.cancelOpenWith?.()
                }}
              >
                {t('取消')}
              </Button>
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(dragOutTask)}
        title={t('正在准备拖出…')}
        footer={null}
        closable={false}
        maskClosable={false}
        keyboard={false}
      >
        <div className="dragon-transfer-body">
          <div className="dragon-transfer-name" title={dragOutTask?.name}>
            {dragOutTask?.name}
          </div>
          <Progress percent={dragOutTask?.percent ?? 0} status="active" />
          <div className="dragon-transfer-name">
            {t('保持按住鼠标，准备好后即可拖到资源管理器或桌面')}
          </div>
          {typeof window.dragonDesktop?.cancelDragOut === 'function' && (
            <div className="dragon-transfer-actions">
              <Button
                size="small"
                onClick={() => {
                  void window.dragonDesktop?.cancelDragOut?.()
                }}
              >
                {t('取消')}
              </Button>
            </div>
          )}
        </div>
      </Modal>

      <MobileMoreSheet
        open={mobileMoreOpen && isMobile}
        onClose={() => setMobileMoreOpen(false)}
        items={moreMenu.items}
        sortKey={sortKey}
        sortAsc={sortAsc}
        onSortKey={setSortKey}
        onToggleSortAsc={toggleSortAsc}
        onAction={handleMoreAction}
      />

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDrawer
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            initialSection={settingsSection}
            backRef={settingsBackRef}
            currentPath={currentPath}
            sitePrefill={sitePrefill}
            onNavigate={goTo}
          />
        </Suspense>
      )}
      <div className="dragon-task-dock">
        <BackgroundTaskPanel tasks={backgroundTasks} onCancel={cancelBackgroundTask} />
        <UploadPanel />
        <RemoteDownloadPanel />
        <DesktopDownloadPanel />
      </div>
    </div>
  )
}
