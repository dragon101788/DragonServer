import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type InputHTMLAttributes,
  type Key,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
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
  Archive,
  CheckSquare,
  ClipboardPaste,
  Cloud,
  Copy,
  FolderPlus,
  FolderUp,
  HardDrive,
  LogOut,
  MoreHorizontal,
  Moon,
  Music,
  Smartphone,
  RefreshCw,
  Scissors,
  ServerCog,
  Settings,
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
import {
  compressEntries,
  extractArchive,
  stripArchiveExtension,
  type ArchiveFormat,
} from '../api/archive'
import {
  CLOUD_SOURCE_PATH,
  DEVICE_ROOT,
  deviceOpen,
  hasStorageAccess,
  isAndroidDevice,
  isDevicePath,
  requestStorageAccess,
} from '../api/device'
import { transferEntry } from '../api/transfer'
import { fetchProfile } from '../api/account'
import { useAuthStore } from '../stores/auth'
import { useClipboardStore, type ClipboardMode } from '../stores/clipboard'
import { useFilesStore, type SortKey, type ViewMode } from '../stores/files'
import { useMusicStore } from '../music/store'
import { useUiStore } from '../stores/ui'
import { useUploadStore } from '../stores/uploads'
import { useIsMobile } from '../hooks/useIsMobile'
import { can } from '../utils/permissions'
import { formatBytes, formatDate, typeLabel } from '../utils/format'
import { isSameOrInside, uniquePath } from '../utils/paths'
import { copyToSystemClipboard, importFromSystemClipboard, isDesktop } from '../utils/desktop'
import { isLightboxMedia, isVideoPreview, previewKind } from '../utils/preview'
import { isTouchContextMenu } from '../utils/touch'
import { FileActions } from '../components/files/FileActions'
import { buildFileMenu } from '../components/files/fileMenu'
import { PhotoWall } from '../components/files/PhotoWall'
import { VirtualFileGrid } from '../components/files/VirtualFileGrid'
import { DesktopFileList } from '../components/files/DesktopFileList'
import { MobileFileList } from '../components/files/MobileFileList'
import { MobileFileGrid } from '../components/files/MobileFileGrid'
import { DirectoryTree } from '../components/layout/DirectoryTree'
import { PathBar } from '../components/layout/PathBar'
import { MobileMoreSheet } from '../components/layout/MobileMoreSheet'
import { MobileViewNav } from '../components/layout/MobileViewNav'
import ChatApp from '../chat/ChatApp'
import PersonalSettingsDrawer from '../components/settings/PersonalSettingsDrawer'
import type { ServerSettingsSection } from '../components/server/ServerSettingsDrawer'
import { UploadPanel } from '../components/upload/UploadPanel'

const ServerSettingsDrawer = lazy(() => import('../components/server/ServerSettingsDrawer'))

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
  return value === 'list' || value === 'grid' || value === 'photos' || value === 'chat'
    ? value
    : null
}

function pathView(): ViewMode | null {
  const pathname = window.location.pathname.toLowerCase()
  if (pathname === '/list' || pathname.startsWith('/list/')) return 'list'
  if (pathname === '/albums' || pathname.startsWith('/albums/')) return 'photos'
  if (pathname === '/file' || pathname.startsWith('/file/')) return 'grid'
  if (pathname === '/chat' || pathname.startsWith('/chat/')) return 'chat'
  return null
}

function clampMenu(x: number, y: number, width: number, height: number) {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
  }
}

// 云盘根、本机根都回到「位置」首页；SD 卡根回到本机存储。
function parentPath(path: string): string {
  // 本机根、云盘根都停留在自身；SD 卡根回到本机根。
  if (path === '/' || path === DEVICE_ROOT) return path
  if (/^\/_sdcard\/[^/]+$/.test(path)) return DEVICE_ROOT
  return dirname(path)
}

export default function FilesView() {
  const params = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const queryClient = useQueryClient()
  const { message, modal } = AntdApp.useApp()
  const isMobile = useIsMobile()

  const currentPath = normalizePath(params['*'] || '')
  const previewName = searchParams.get('preview')
  const embed = searchParams.get('embed') === '1'

  const storedView = useFilesStore((state) => state.viewMode)
  const storeSetView = useFilesStore((state) => state.setViewMode)
  const sortKey = useFilesStore((state) => state.sortKey)
  const sortAsc = useFilesStore((state) => state.sortAsc)
  const setSortKey = useFilesStore((state) => state.setSortKey)
  const toggleSortAsc = useFilesStore((state) => state.toggleSortAsc)
  const addFiles = useUploadStore((state) => state.addFiles)
  const clipboardEntries = useClipboardStore((state) => state.entries)
  const setClipboard = useClipboardStore((state) => state.setClipboard)
  const clearClipboard = useClipboardStore((state) => state.clear)
  const username = useAuthStore((state) => state.username)
  const logout = useAuthStore((state) => state.logout)
  const token = useAuthStore((state) => state.token)
  const loggedIn = Boolean(token)
  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: loggedIn && Boolean(username),
    staleTime: 60_000,
  })
  const profileRoles = Array.isArray(profileQuery.data?.role)
    ? profileQuery.data.role.map(String)
    : profileQuery.data?.role
      ? [String(profileQuery.data.role)]
      : []
  const isSuperAdmin = profileRoles.includes('SuperAdmin')
  const theme = useUiStore((state) => state.theme)
  const toggleTheme = useUiStore((state) => state.toggleTheme)

  const [routeMode, setRouteMode] = useState<ViewMode | null>(() => pathView())
  const requestedView = routeMode ?? parseView(searchParams.get('view')) ?? storedView
  // 未登录时没有 AI 对话入口；如果停留在聊天视图，退回列表。
  const viewMode: ViewMode = !loggedIn && requestedView === 'chat' ? 'list' : requestedView
  useEffect(() => {
    if (loggedIn || requestedView !== 'chat') return
    // 同步掉持久化的 chat，避免下次登录后直接落到聊天视图。
    storeSetView('list')
    setRouteMode('list')
  }, [loggedIn, requestedView, storeSetView])

  // 聊天视图首次打开后保持挂载，切到其他视图只是隐藏：
  // 避免每次进入都重新订阅、拉取历史，消息和滚动位置也能保留。
  const [chatMounted, setChatMounted] = useState(viewMode === 'chat')
  useEffect(() => {
    if (viewMode === 'chat') setChatMounted(true)
  }, [viewMode])

  useEffect(() => {
    const onPopState = () => setRouteMode(pathView())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // 从系统设置授权「所有文件访问权限」返回后，重新拉取目录。
  useEffect(() => {
    const onStorageChanged = () => {
      void queryClient.invalidateQueries({ queryKey: ['dir'] })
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
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [detailEntry, setDetailEntry] = useState<Entry | null>(null)
  const [previewEntry, setPreviewEntry] = useState<Entry | null>(null)
  const [viewerPipActive, setViewerPipActive] = useState(false)
  const [shareEntry, setShareEntry] = useState<Entry | null>(null)
  const [apkTask, setApkTask] = useState<{ name: string; percent: number } | null>(null)
  const [activeEntry, setActiveEntry] = useState<Entry | null>(null)
  const [contextMenu, setContextMenu] = useState<{ entry: Entry; x: number; y: number } | null>(
    null,
  )
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null)
  const [destination, setDestination] = useState<{ entry: Entry; mode: 'move' | 'copy' } | null>(
    null,
  )
  const [searchInput, setSearchInput] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [activeSearch, setActiveSearch] = useState<{ term: string; path: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [treeOverlayOpen, setTreeOverlayOpen] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)

  // 切回桌面宽度时收起底部面板，避免再次变窄时意外弹开。
  useEffect(() => {
    if (!isMobile) setMobileMoreOpen(false)
  }, [isMobile])
  const [embedBarVisible, setEmbedBarVisible] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState('profile')
  const [serverSettingsOpen, setServerSettingsOpen] = useState(false)
  const [serverSettingsSection, setServerSettingsSection] =
    useState<ServerSettingsSection>('users')
  const serverSettingsBackRef = useRef<(() => boolean) | null>(null)
  const [sitePrefill, setSitePrefill] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const pastingRef = useRef(false)
  const transferAbortRef = useRef<AbortController | null>(null)
  const skipAuthRedirectRef = useRef(false)
  const [transfer, setTransfer] = useState<{
    title: string
    name: string
    percent: number
  } | null>(null)

  const deviceMode = isDevicePath(currentPath)
  const setSourcePath = useFilesStore((state) => state.setSourcePath)

  // 记住每个来源最后浏览的目录，切换来源时回到原路径。
  useEffect(() => {
    setSourcePath(deviceMode ? 'device' : 'cloud', currentPath)
  }, [currentPath, deviceMode, setSourcePath])

  // 未登录时访问云盘路径（旧链接/深链接）直接去登录页；本机路径不受影响。
  useEffect(() => {
    if (skipAuthRedirectRef.current) return
    if (loggedIn) return
    if (isDevicePath(currentPath)) return
    if (currentPath === '/_login') return
    navigate('/_login', { replace: true })
  }, [currentPath, loggedIn, navigate])

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['dir', currentPath],
    queryFn: ({ signal }) => listDirectory(currentPath, signal),
  })
  const quotaQuery = useQuery({
    queryKey: ['quota'],
    queryFn: getQuota,
    staleTime: 60_000,
    enabled: !deviceMode,
  })

  const effectiveSearch =
    activeSearch && activeSearch.path === currentPath ? activeSearch : null
  const searchActive = Boolean(effectiveSearch)
  const searchQuery = useQuery({
    queryKey: ['search', effectiveSearch?.path, effectiveSearch?.term],
    queryFn: ({ signal }) => {
      if (!effectiveSearch) throw new Error('搜索条件为空')
      return searchFiles(effectiveSearch.path, effectiveSearch.term, signal)
    },
    enabled: Boolean(effectiveSearch),
    retry: 0,
    staleTime: 30_000,
  })

  const entries = useMemo(() => {
    const source = searchActive ? (searchQuery.data ?? []) : (data?.entries ?? [])
    const list = searchActive ? [...source].slice(0, 500) : [...source]
    // 本机根目录里提供「云盘」入口，和云盘根里的「本机存储」对称。
    if (!searchActive && currentPath === DEVICE_ROOT && isAndroidDevice()) {
      list.unshift({
        path: CLOUD_SOURCE_PATH,
        name: loggedIn ? '云盘' : '云盘（未登录）',
        type: 'directory',
        readonly: true,
        contentType: 'httpd/unix-directory',
        size: 0,
        created: '',
        modified: '',
        limits: [],
      })
    }
    const sign = sortAsc ? 1 : -1
    list.sort((a, b) => {
      // 来源入口固定排在最前面
      if (a.path === CLOUD_SOURCE_PATH && b.path !== CLOUD_SOURCE_PATH) return -1
      if (b.path === CLOUD_SOURCE_PATH && a.path !== CLOUD_SOURCE_PATH) return 1
      if (a.path === DEVICE_ROOT && b.path !== DEVICE_ROOT) return -1
      if (b.path === DEVICE_ROOT && a.path !== DEVICE_ROOT) return 1
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      if (sortKey === 'size') return (a.size - b.size) * sign
      if (sortKey === 'modified') {
        return (new Date(a.modified).getTime() - new Date(b.modified).getTime()) * sign
      }
      return a.name.localeCompare(b.name, 'zh-CN') * sign
    })
    return list
  }, [currentPath, data?.entries, loggedIn, searchActive, searchQuery.data, sortAsc, sortKey])

  const audioEntries = useMemo(
    () => entries.filter((entry) => entry.type === 'file' && previewKind(entry) === 'audio'),
    [entries],
  )

  const contentLoading = searchActive ? searchQuery.isLoading : isLoading
  const contentError = searchActive ? searchQuery.isError : isError
  const contentErrorMessage = searchActive ? searchQuery.error : error
  const contentRefetch = () => {
    if (searchActive) {
      void searchQuery.refetch()
    } else {
      void refetch()
    }
  }

  const updateQuery = useCallback(
    (mutate: (next: URLSearchParams) => void) => {
      const next = new URLSearchParams(searchParams)
      mutate(next)
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const changeView = (mode: ViewMode) => {
    storeSetView(mode)
    setSelectMode(false)
    const currentRoute = pathView()
    if (mode === 'chat' || currentRoute !== null) {
      setRouteMode(mode)
      const prefixes: Record<ViewMode, string> = {
        list: '/list/',
        grid: '/file/',
        photos: '/albums/',
        chat: '/chat/',
      }
      window.history.pushState(null, '', `${prefixes[mode]}${window.location.hash || '#/'}`)
      return
    }
    // 旧 /files/ 入口保留 query 方式，避免破坏旧链接和测试。
    updateQuery((next) => next.set('view', mode))
  }

  const ensureDeviceAccess = useCallback(
    (path: string): boolean => {
      if (!isDevicePath(path) || hasStorageAccess()) return true
      modal.confirm({
        title: '需要文件访问权限',
        content:
          '浏览手机内部存储和 SD 卡需要开启「所有文件访问权限」。授权后返回 App 即可继续浏览；系统分区和部分应用目录始终不可访问。',
        okText: '去授权',
        cancelText: '取消',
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
      setActiveSearch(null)
      setSearchInput('')
      setSearchOpen(false)
      setSelectMode(false)
      setTreeOverlayOpen(false)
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

  // 点击来源图标：切到另一个来源最后浏览的目录，而不是回到根目录。
  const switchSource = useCallback(() => {
    const { lastDevicePath, lastCloudPath } = useFilesStore.getState()
    if (deviceMode) {
      goTo(loggedIn ? lastCloudPath : '/')
    } else {
      goTo(lastDevicePath)
    }
  }, [deviceMode, goTo, loggedIn])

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
      title: '下载并安装 APK？',
      content: `「${entry.name}」会下载到手机 Download 目录，完成后自动打开系统安装器。`,
      okText: '下载并安装',
      cancelText: '取消',
      onOk: () => {
        let timer: number | undefined
        const finish = (ok: boolean, text?: string) => {
          if (timer !== undefined) window.clearTimeout(timer)
          timer = undefined
          delete window.__dragonApkProgress
          delete window.__dragonApkResult
          setApkTask(null)
          if (ok) message.success('下载完成，正在打开安装器')
          else message.error(text || '下载安装包失败')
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
          finish(false, '无法开始下载，请先在设置里允许安装未知应用')
          return
        }
        // 兜底：原生一直没回调时不要让进度条永远停在 0%。
        timer = window.setTimeout(() => finish(false, '下载没有开始，请重试'), 20000)
      },
    })
  }

  const openEntry = (entry: Entry) => {
    if (entry.path === CLOUD_SOURCE_PATH) {
      if (loggedIn) goTo('/')
      else navigate('/_login')
      return
    }
    if (entry.type === 'directory' && !ensureDeviceAccess(entry.path)) return
    const isVolumeRoot =
      entry.path === DEVICE_ROOT || /^\/_sdcard\/[^/]+$/.test(entry.path)
    if (
      entry.type === 'directory' &&
      isDevicePath(entry.path) &&
      entry.limits.length === 0 &&
      !isVolumeRoot
    ) {
      // /Android/data、/Android/obb 等受系统限制的目录
      message.warning('系统限制访问该目录')
      return
    }
    setActiveEntry(entry)
    const isApk = entry.type === 'file' && /\.apk$/i.test(entry.name)
    if (entry.type === 'directory') {
      goTo(entry.path)
    } else if (isApk && isDevicePath(entry.path)) {
      // 手机本机 APK：系统安装器
      deviceOpen(entry.path)
    } else if (isApk && window.DragonAndroid?.downloadAndInstallApk) {
      // 云盘 APK：下载到 Download 后安装
      installApkFromCloud(entry)
    } else if (previewKind(entry) === 'audio') {
      // 音频交给全局音乐播放器，播放列表取当前目录里的全部音频。
      useMusicStore.getState().playEntries(entries.length ? entries : [entry], entry.path)
    } else {
      setPreviewEntry(entry)
    }
  }

  const closePreview = () => {
    setPreviewEntry(null)
    setViewerPipActive(false)
    if (previewName) {
      updateQuery((next) => next.delete('preview'))
    }
  }

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['dir', currentPath] })
    void queryClient.invalidateQueries({ queryKey: ['quota'] })
  }, [currentPath, queryClient])

  const canUpload = data?.self ? can('upload', data.self) : false
  const selectedEntries = entries.filter((entry) => selectedRowKeys.includes(entry.path))
  const showMobileNav = isMobile && !embed && selectedEntries.length === 0
  const canDeleteSelection =
    selectedEntries.length > 0 && selectedEntries.every((entry) => can('delete', entry))

  const currentSelection = () =>
    selectedEntries.length
      ? selectedEntries
      : activeEntry && entries.some((entry) => entry.path === activeEntry.path)
        ? [activeEntry]
        : []

  const copyEntries = (items: Entry[], mode: ClipboardMode) => {
    if (!items.length) {
      message.info('请先选择文件或文件夹')
      return
    }
    const allowed = items.filter((entry) =>
      mode === 'cut' ? can('delete', entry) : can('download', entry),
    )
    if (!allowed.length) {
      message.warning(mode === 'cut' ? '没有可剪切的项目' : '没有可复制的项目')
      return
    }
    setClipboard(mode, allowed, currentPath)
    const verb = mode === 'cut' ? '已剪切' : '已复制'
    if (isDesktop()) {
      const key = 'dragon-system-copy'
      message.loading({ content: '正在准备系统剪贴板…', key, duration: 0 })
      void copyToSystemClipboard(allowed).then((result) => {
        if (result.ok) {
          const failed = result.failed ? `，${result.failed} 项无法转换` : ''
          message.success({
            content: `${verb} ${allowed.length} 项（站内 + 系统剪贴板${failed}）`,
            key,
          })
        } else {
          message.warning({
            content: `已复制到站内剪贴板；系统剪贴板写入失败${
              result.error ? `：${result.error}` : ''
            }`,
            key,
          })
        }
      })
    } else {
      message.success(`${verb} ${allowed.length} 项`)
    }
  }

  const copySelection = (mode: ClipboardMode) => copyEntries(currentSelection(), mode)

  const runTransfers = async (
    title: string,
    items: { entry: Entry; target: string; mode: 'copy' | 'cut' }[],
  ): Promise<{ success: number; failed: number; aborted: boolean }> => {
    const controller = new AbortController()
    transferAbortRef.current = controller
    let success = 0
    let failed = 0
    let aborted = false
    try {
      for (const item of items) {
        setTransfer({ title, name: item.entry.name, percent: 0 })
        try {
          await transferEntry(
            {
              source: item.entry.path,
              target: item.target,
              mode: item.mode,
              type: item.entry.type,
              size: item.entry.size,
            },
            (progress) =>
              setTransfer({ title, name: item.entry.name, percent: progress.percent }),
            controller.signal,
          )
          success += 1
        } catch {
          if (controller.signal.aborted) {
            aborted = true
            break
          }
          failed += 1
        }
      }
    } finally {
      transferAbortRef.current = null
      setTransfer(null)
      void queryClient.invalidateQueries({ queryKey: ['dir'] })
    }
    return { success, failed, aborted }
  }

  // 云盘与手机之间的粘贴：逐项分块传输，剪切在全部成功后再删除源。
  const pasteAcrossBackends = async () => {
    const clip = useClipboardStore.getState()
    const action = clip.mode === 'cut' ? '移动' : '复制'
    pastingRef.current = true
    const items: { entry: Entry; target: string; mode: 'copy' | 'cut' }[] = []
    const remaining: Entry[] = []
    try {
      for (const entry of clip.entries) {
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
      const result = items.length
        ? await runTransfers(`正在${action}到${isDevicePath(currentPath) ? '手机' : '云盘'}`, items)
        : { success: 0, failed: clip.entries.length, aborted: false }
      if (clip.mode === 'cut') {
        if (result.aborted || result.failed || remaining.length) {
          // 有失败/取消时保留整个剪贴板，避免漏掉未传输成功的项。
          setClipboard('cut', clip.entries, clip.sourcePath)
        } else {
          clearClipboard()
        }
      }
      refresh()
      if (!result.success) {
        message.error(`跨端${action}失败`)
      } else if (result.aborted) {
        message.warning(`已取消，成功 ${result.success} 项`)
      } else if (result.failed) {
        message.warning(`已${action} ${result.success} 项，失败 ${result.failed} 项`)
      } else {
        message.success(`已${action} ${result.success} 项`)
      }
    } finally {
      pastingRef.current = false
    }
  }

  const pasteFromInternalClipboard = async () => {
    if (pastingRef.current) return
    const clip = useClipboardStore.getState()
    if (!clip.entries.length) {
      message.info('剪贴板为空')
      return
    }
    if (!canUpload) {
      message.warning('当前目录不允许写入')
      return
    }
    if (isDevicePath(clip.sourcePath) !== isDevicePath(currentPath)) {
      await pasteAcrossBackends()
      return
    }

    pastingRef.current = true
    const key = 'dragon-clipboard-paste'
    const action = clip.mode === 'cut' ? '移动' : '复制'
    message.loading({ content: `正在${action} ${clip.entries.length} 项…`, key, duration: 0 })

    let success = 0
    let failed = 0
    let noop = 0
    const skipped: string[] = []
    const remaining: Entry[] = []
    const sourceDirs = new Set<string>()

    try {
      for (const entry of clip.entries) {
        if (clip.mode === 'cut' ? !can('delete', entry) : !can('download', entry)) {
          failed += 1
          remaining.push(entry)
          continue
        }
        if (entry.type === 'directory' && isSameOrInside(currentPath, entry.path)) {
          skipped.push(entry.name)
          remaining.push(entry)
          continue
        }
        const rawTarget = joinPath(currentPath, entry.name)
        if (clip.mode === 'cut' && normalizePath(rawTarget) === normalizePath(entry.path)) {
          noop += 1
          remaining.push(entry)
          continue
        }
        try {
          const target = await uniquePath(rawTarget, entry.type === 'directory')
          if (clip.mode === 'cut') {
            await move(entry.path, target, false, 600_000)
          } else {
            await copy(entry.path, target, false, 600_000)
          }
          success += 1
          sourceDirs.add(dirname(entry.path))
        } catch {
          failed += 1
          remaining.push(entry)
        }
      }
    } finally {
      pastingRef.current = false
    }

    refresh()
    for (const dir of sourceDirs) {
      void queryClient.invalidateQueries({ queryKey: ['dir', dir] })
    }
    if (clip.mode === 'cut') {
      if (remaining.length) setClipboard('cut', remaining, clip.sourcePath)
      else clearClipboard()
    }

    const parts: string[] = []
    if (success) parts.push(`已${action} ${success} 项`)
    if (failed) parts.push(`失败 ${failed} 项`)
    if (skipped.length) parts.push(`跳过 ${skipped.length} 项（不能粘贴到自身子目录）`)
    if (noop) parts.push(`已在当前目录 ${noop} 项`)
    const content = parts.join('，') || `${action}失败`

    if (success && !failed && !skipped.length) {
      message.success({ content, key })
    } else if (success || skipped.length || noop) {
      message.warning({ content, key })
    } else {
      message.error({ content, key })
    }
  }

  const pasteClipboard = async () => {
    if (pastingRef.current) return
    if (isDesktop()) {
      pastingRef.current = true
      const key = 'dragon-system-paste'
      message.loading({ content: '正在处理系统剪贴板…', key, duration: 0 })
      const system = await importFromSystemClipboard(currentPath).catch((error: unknown) => ({
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      }))
      pastingRef.current = false

      if (system.status === 'imported') {
        const count = system.imported?.length ?? 0
        if (system.failed?.length) {
          message.warning({
            content: `已从系统剪贴板导入 ${count} 项，${system.failed.length} 项失败：${
              system.failed[0]?.error ?? ''
            }`,
            key,
          })
        } else {
          message.success({ content: `已从系统剪贴板导入 ${count} 项`, key })
        }
        refresh()
        return
      }
      if (system.status === 'error') {
        message.error({ content: system.error || '从系统剪贴板导入失败', key })
        return
      }
      message.destroy(key)
    }
    await pasteFromInternalClipboard()
  }

  const totalSize = useMemo(
    () => entries.reduce((sum, entry) => (entry.type === 'file' ? sum + entry.size : sum), 0),
    [entries],
  )
  const quota = deviceMode ? null : quotaQuery.data
  const quotaPercent =
    quota && quota.total > 0 ? Math.min(100, Math.round((quota.used / quota.total) * 100)) : 0
  const statusText =
    entries.length > 0
      ? `${searchActive ? '搜索 ' : ''}${entries.length} 项${
          totalSize > 0 ? ` · ${formatBytes(totalSize)}` : ''
        }${effectiveSearch && (searchQuery.data?.length ?? 0) > 500 ? '（上限 500）' : ''}`
      : ''

  const queueFiles = async (files: File[]) => {
    if (!files.length) return
    if (!canUpload) {
      message.warning('当前目录不允许上传')
      return
    }
    try {
      await addFiles(files, currentPath)
      message.success(`已加入上传队列（${files.length} 个文件）`)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加入上传队列失败')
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
    void queueFiles(Array.from(event.dataTransfer.files))
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault()
      setDragActive(true)
    }
  }

  const openUpload = () => {
    if (!canUpload) {
      message.warning('当前目录不允许上传')
      return
    }
    fileInputRef.current?.click()
  }

  const openFolderUpload = () => {
    if (!canUpload) {
      message.warning('当前目录不允许上传')
      return
    }
    folderInputRef.current?.click()
  }

  const openNewFolder = () => {
    if (!canUpload) {
      message.warning('当前目录不允许上传')
      return
    }
    setFolderName('')
    setFolderOpen(true)
  }

  const handleCreateFolder = async () => {
    const name = folderName.trim()
    if (!name) {
      message.warning('请输入文件夹名称')
      return
    }
    if (/[\\/]/.test(name)) {
      message.warning('名称不能包含斜杠')
      return
    }
    setBusy(true)
    try {
      await mkdir(joinPath(currentPath, name))
      message.success('文件夹已创建')
      setFolderOpen(false)
      setFolderName('')
      refresh()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建文件夹失败')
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
      message.warning('名称不能包含斜杠')
      return
    }
    setBusy(true)
    try {
      await move(renameEntry.path, joinPath(dirname(renameEntry.path), name))
      message.success('已重命名')
      setRenameEntry(null)
      refresh()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '重命名失败')
    } finally {
      setBusy(false)
    }
  }

  const openExtract = (entry: Entry) => {
    if (!canUpload) {
      message.warning('当前目录不允许写入')
      return
    }
    setExtractEntry(entry)
    setExtractName(stripArchiveExtension(entry.name))
    setExtractPassword('')
  }

  const handleExtract = async () => {
    if (!extractEntry) return
    const folder = extractName.trim()
    if (!folder) {
      message.warning('请输入解压后的文件夹名称')
      return
    }
    if (/[\\/]/.test(folder)) {
      message.warning('名称不能包含斜杠')
      return
    }
    setArchiveBusy(true)
    const key = 'dragon-archive'
    message.loading({ content: '正在解压…', key, duration: 0 })
    try {
      const result = await extractArchive(
        extractEntry.path,
        joinPath(currentPath, folder),
        extractPassword.trim() || undefined,
      )
      message.success({
        content: `已解压 ${result.files} 个文件到「${basename(result.path)}」`,
        key,
      })
      setExtractEntry(null)
      refresh()
    } catch (error) {
      message.error({
        content: error instanceof Error ? error.message : '解压失败',
        key,
      })
    } finally {
      setArchiveBusy(false)
    }
  }

  const openCompress = (items: Entry[]) => {
    const cloudItems = items.filter((entry) => !isDevicePath(entry.path))
    if (!cloudItems.length) {
      message.warning('手机本机文件暂不支持压缩')
      return
    }
    if (cloudItems.length !== items.length) {
      message.warning(`已忽略 ${items.length - cloudItems.length} 个本机文件`)
    }
    if (!canUpload) {
      message.warning('当前目录不允许写入')
      return
    }
    const base =
      cloudItems.length === 1 ? stripArchiveExtension(cloudItems[0].name) : '新建压缩包'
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
      return `${base || '新建压缩包'}.${format}`
    })
  }

  const handleCompress = async () => {
    if (!compressTargets?.length) return
    let name = compressName.trim()
    if (!name) {
      message.warning('请输入压缩包名称')
      return
    }
    if (/[\\/]/.test(name)) {
      message.warning('名称不能包含斜杠')
      return
    }
    const extension = `.${compressFormat}`
    if (!name.toLowerCase().endsWith(extension)) name += extension

    setArchiveBusy(true)
    const key = 'dragon-archive'
    message.loading({ content: '正在压缩…', key, duration: 0 })
    try {
      const result = await compressEntries(
        compressTargets.map((entry) => entry.path),
        joinPath(currentPath, name),
        compressFormat,
        compressFormat === '7z' ? compressPassword.trim() || undefined : undefined,
      )
      message.success({ content: `已创建「${basename(result.path)}」`, key })
      setCompressTargets(null)
      refresh()
    } catch (error) {
      message.error({
        content: error instanceof Error ? error.message : '压缩失败',
        key,
      })
    } finally {
      setArchiveBusy(false)
    }
  }

  const confirmDelete = (entry: Entry) => {
    modal.confirm({
      title: `删除「${entry.name}」？`,
      content:
        entry.type === 'directory'
          ? '文件夹及其内容将被删除，且不可恢复。'
          : '文件将被删除，且不可恢复。',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await remove(entry.path)
          message.success('已删除')
          setSelectedRowKeys((keys) => keys.filter((key) => key !== entry.path))
          refresh()
        } catch (error) {
          message.error(error instanceof Error ? error.message : '删除失败')
        }
      },
    })
  }

  const confirmBatchDelete = () => {
    if (!selectedEntries.length) return
    modal.confirm({
      title: `删除选中的 ${selectedEntries.length} 项？`,
      content: '选中的文件和文件夹将被删除，且不可恢复。',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        let failed = 0
        for (const entry of selectedEntries) {
          if (!can('delete', entry)) continue
          try {
            await remove(entry.path)
          } catch {
            failed += 1
          }
        }
        setSelectedRowKeys([])
        setSelectMode(false)
        refresh()
        if (failed) {
          message.warning(`部分项目删除失败（${failed} 个）`)
        } else {
          message.success('已删除选中项')
        }
      },
    })
  }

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
    download(entry.path)
  }

  const openMove = (entry: Entry) => setDestination({ entry, mode: 'move' })
  const openCopy = (entry: Entry) => setDestination({ entry, mode: 'copy' })

  const handleDestination = async (destinationDir: string) => {
    if (!destination) return
    const { entry, mode } = destination
    const target = joinPath(destinationDir, entry.name)
    const cross = isDevicePath(entry.path) !== isDevicePath(destinationDir)
    try {
      if (cross) {
        const uniqueTarget = await uniquePath(target, entry.type === 'directory')
        setDestination(null)
        const action = mode === 'move' ? '移动' : '复制'
        const result = await runTransfers(`正在${action}到${isDevicePath(destinationDir) ? '手机' : '云盘'}`, [
          { entry, target: uniqueTarget, mode: mode === 'move' ? 'cut' : 'copy' },
        ])
        if (result.aborted) {
          message.warning('已取消传输')
        } else if (result.failed) {
          message.error(`${action}失败`)
        } else {
          message.success(`已${action}`)
          setSelectedRowKeys((keys) => keys.filter((key) => key !== entry.path))
        }
        void queryClient.invalidateQueries({ queryKey: ['dir', destinationDir] })
        void queryClient.invalidateQueries({ queryKey: ['dir', dirname(entry.path)] })
        refresh()
        return
      }
      if (mode === 'move') {
        await move(entry.path, target)
      } else {
        await copy(entry.path, target)
      }
      message.success(mode === 'move' ? '已移动' : '已复制')
      setDestination(null)
      setSelectedRowKeys((keys) => keys.filter((key) => key !== entry.path))
      void queryClient.invalidateQueries({ queryKey: ['dir', destinationDir] })
      void queryClient.invalidateQueries({ queryKey: ['dir', dirname(entry.path)] })
      refresh()
    } catch (error) {
      message.error(
        error instanceof Error
          ? error.message
          : mode === 'move'
            ? '移动失败'
            : '复制失败',
      )
    }
  }

  const openContextMenu = (entry: Entry, event: PointEvent) => {
    event.preventDefault?.()
    setBlankMenu(null)
    setActiveEntry(entry)
    // 右键只打开该项的操作菜单，不进入选中态；多选走 header「多选」按钮、Ctrl+点击或「更多 → 多选」。
    setContextMenu({ entry, ...clampMenu(event.clientX, event.clientY, 210, 460) })
  }

  const toggleEntrySelection = (entry: Entry) => {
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
      setSelectMode(false)
      return
    }
    setSelectMode(true)
  }

  // 移动端长按：进入多选模式（显示复选框）并选中该项，不弹桌面风格的浮动菜单。
  const selectEntryFromLongPress = (entry: Entry) => {
    setBlankMenu(null)
    setActiveEntry(entry)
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

  const openSettings = (tab = 'profile') => {
    setSettingsTab(tab)
    if (tab !== 'site') setSitePrefill(null)
    setSettingsOpen(true)
  }

  const deploySite = (entry: Entry) => {
    setSettingsTab('site')
    setSitePrefill(entry.path)
    setSettingsOpen(true)
  }

  const fileMenuHandlers = {
    onOpen: openEntry,
    onPreview: setPreviewEntry,
    onDownload: handleDownload,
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
      if (transfer) {
        transferAbortRef.current?.abort()
        return 'handled'
      }
      if (contextMenu || blankMenu) {
        setContextMenu(null)
        setBlankMenu(null)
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
      if (serverSettingsOpen) {
        const handled = serverSettingsBackRef.current?.()
        if (!handled) setServerSettingsOpen(false)
        return 'handled'
      }
      if (settingsOpen) {
        setSettingsOpen(false)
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
    previewTarget,
    shareEntry,
    transfer,
    destination,
    detailEntry,
    renameEntry,
    extractEntry,
    compressTargets,
    folderOpen,
    serverSettingsOpen,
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
    modalOpen: Boolean(
      folderOpen ||
        renameEntry ||
        extractEntry ||
        compressTargets ||
        detailEntry ||
        previewTarget ||
        shareEntry ||
        destination,
    ),
    openEntry,
    openRename,
    confirmDelete,
    confirmBatchDelete,
    copySelection,
    paste: pasteClipboard,
    goTo,
    changeView,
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
      modalOpen: Boolean(
        folderOpen || renameEntry || detailEntry || previewTarget || shareEntry || destination,
      ),
      openEntry,
      openRename,
      confirmDelete,
      confirmBatchDelete,
      copySelection,
      paste: pasteClipboard,
      goTo,
      changeView,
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

      if (event.altKey && (event.key === '1' || event.key === '2' || event.key === '3')) {
        event.preventDefault()
        context.changeView(event.key === '1' ? 'list' : event.key === '2' ? 'grid' : 'photos')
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

  const hasClientSettings =
    typeof window.dragonDesktop?.openSettings === 'function' ||
    typeof window.DragonAndroid?.openSettings === 'function'
  const canCheckUiUpdate =
    (isAndroidDevice() && typeof window.DragonAndroid?.checkUiUpdate === 'function') ||
    (isDesktop() && typeof window.dragonDesktop?.checkUiUpdate === 'function')

  const openClientSettings = () => {
    if (typeof window.dragonDesktop?.openSettings === 'function') {
      window.dragonDesktop.openSettings()
      return
    }
    window.DragonAndroid?.openSettings()
  }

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
      case 'client-settings':
        openClientSettings()
        break
      case 'settings':
        openSettings()
        break
      case 'server-settings':
        setServerSettingsSection('users')
        setServerSettingsOpen(true)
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
      case 'ui-update':
        if (isAndroidDevice()) window.DragonAndroid?.checkUiUpdate?.(true)
        else window.dragonDesktop?.checkUiUpdate?.(true)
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
        label: '上传文件',
        disabled: !canUpload,
      },
      {
        key: 'upload-folder',
        icon: <FolderUp size={14} />,
        label: '上传文件夹',
        disabled: !canUpload,
      },
      {
        key: 'new-folder',
        icon: <FolderPlus size={14} />,
        label: '新建文件夹',
        disabled: !canUpload,
      },
      {
        key: 'paste',
        icon: <ClipboardPaste size={14} />,
        label: clipboardEntries.length ? `粘贴（${clipboardEntries.length} 项）` : '粘贴',
        disabled: !canUpload || clipboardEntries.length === 0,
      },
      ...(audioEntries.length
        ? [
            {
              key: 'play-music',
              icon: <Music size={14} />,
              label: `播放全部音乐（${audioEntries.length}）`,
            },
          ]
        : []),
      ...(isAndroidDevice()
        ? [
            {
              key: 'source-device',
              icon: <Smartphone size={14} />,
              label: deviceMode ? '本机存储（当前）' : '本机存储',
              disabled: deviceMode,
            },
            {
              key: 'source-cloud',
              icon: <Cloud size={14} />,
              label: loggedIn ? (deviceMode ? '云盘' : '云盘（当前）') : '登录云盘',
              disabled: !deviceMode && loggedIn,
            },
          ]
        : []),
      { type: 'divider' },
      {
        key: 'sort',
        label: '排序',
        children: [
          { key: 'sort-name', label: `名称${sortKey === 'name' ? ' ✓' : ''}` },
          { key: 'sort-modified', label: `修改时间${sortKey === 'modified' ? ' ✓' : ''}` },
          { key: 'sort-size', label: `大小${sortKey === 'size' ? ' ✓' : ''}` },
          { type: 'divider' },
          {
            key: 'sort-dir',
            label: sortAsc ? '当前升序，点击改为降序' : '当前降序，点击改为升序',
          },
        ],
      },
      {
        key: 'refresh',
        icon: <RefreshCw size={14} />,
        label: '刷新',
      },
      {
        key: 'theme',
        icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        label: theme === 'dark' ? '浅色主题' : '深色主题',
      },
      ...(!searchActive
        ? [
            {
              key: 'select',
              icon: <CheckSquare size={14} />,
              label: selectMode ? '退出多选' : '多选',
            },
          ]
        : []),
      ...(hasClientSettings
        ? [
            {
              key: 'client-settings',
              icon: <Settings size={14} />,
              label: '客户端设置',
            },
          ]
        : []),
      ...(canCheckUiUpdate
        ? [
            {
              key: 'ui-update',
              icon: <RefreshCw size={14} />,
              label: '检查界面更新',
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
                ? '本机存储 · 不计入云盘配额'
                : quota
                  ? `存储 ${formatBytes(quota.used)} / ${formatBytes(quota.total)}`
                  : '正在读取配额…',
              disabled: true,
            },
            {
              key: 'account',
              icon: <User size={14} />,
              label: username ? `账号：${username}` : '账号',
              disabled: true,
            },
            {
              key: 'settings',
              icon: <Settings size={14} />,
              label: '个人设置',
            },
            ...(isSuperAdmin
              ? [
                  {
                    key: 'server-settings',
                    icon: <ServerCog size={14} />,
                    label: '服务器设置',
                  },
                ]
              : []),
            {
              key: 'logout',
              icon: <LogOut size={14} />,
              label: '退出登录',
            },
          ]
        : []),
    ],
    onClick: ({ key }) => handleMoreAction(key),
  }

  const blankMenuItems: MenuProps['items'] = [
    { key: 'upload', icon: <Upload size={14} />, label: '上传文件', disabled: !canUpload },
    {
      key: 'upload-folder',
      icon: <FolderUp size={14} />,
      label: '上传文件夹',
      disabled: !canUpload,
    },
    {
      key: 'new-folder',
      icon: <FolderPlus size={14} />,
      label: '新建文件夹',
      disabled: !canUpload,
    },
    {
      key: 'paste',
      icon: <ClipboardPaste size={14} />,
      label: clipboardEntries.length ? `粘贴（${clipboardEntries.length} 项）` : '粘贴',
      disabled: !canUpload || clipboardEntries.length === 0,
    },
    { type: 'divider' },
    { key: 'refresh', icon: <RefreshCw size={14} />, label: '刷新' },
  ]

  const onBlankMenuClick: MenuProps['onClick'] = ({ key }) => {
    setBlankMenu(null)
    if (key === 'upload') openUpload()
    else if (key === 'upload-folder') openFolderUpload()
    else if (key === 'new-folder') openNewFolder()
    else if (key === 'paste') void pasteClipboard()
    else if (key === 'refresh') contentRefetch()
  }

  const renderContent = () => {
    if (contentError) {
      return (
        <div className="dragon-state">
          <Result
            status="error"
            title={searchActive ? '搜索失败' : '目录加载失败'}
            subTitle={
              contentErrorMessage instanceof Error
                ? contentErrorMessage.message
                : String(contentErrorMessage)
            }
            extra={
              <Button type="primary" onClick={contentRefetch}>
                重试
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

    if (!entries.length) {
      return (
        <div className="dragon-state">
          {searchActive ? (
            <Empty description={`没有找到匹配「${effectiveSearch?.term ?? ''}」的文件`}>
              <Button
                onClick={() => {
                  setActiveSearch(null)
                  setSearchInput('')
                }}
              >
                退出搜索
              </Button>
            </Empty>
          ) : (
            <Empty description="这个文件夹是空的">
              {canUpload && (
                <Button type="primary" icon={<Upload size={16} />} onClick={openUpload}>
                  上传文件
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
          onLongPress={selectEntryFromLongPress}
          onContextMenu={openContextMenu}
          renderActions={(entry) => (
            <FileActions className="dragon-photo-action" entry={entry} {...fileMenuHandlers} />
          )}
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
            onLongPress={selectEntryFromLongPress}
            onContextMenu={openContextMenu}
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
          onLongPress={selectEntryFromLongPress}
          onContextMenu={openContextMenu}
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
          onToggleSelect={toggleEntrySelection}
          onOpen={openEntry}
          onContextMenu={openContextMenu}
          renderActions={(entry) => (
            <FileActions className="dragon-card-action" entry={entry} {...fileMenuHandlers} />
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
        onActivate={setActiveEntry}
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
      />
    )
  }

  const treeSidebar = (
    <aside className="dragon-tree">
      <div className="dragon-tree-head">
        <span className="dragon-brand-mark">D</span>
        <span className="dragon-tree-brand">Dragon 云盘</span>
      </div>
      <DirectoryTree currentPath={currentPath} onNavigate={goTo} />
      <div className="dragon-tree-foot">
        <div className="dragon-tree-quota">
          <div className="dragon-tree-quota-line">
            <HardDrive size={13} />
            <span>
              {quota
                ? `${formatBytes(quota.used)} / ${formatBytes(quota.total)}`
                : '正在读取配额…'}
            </span>
          </div>
          <div className="dragon-tree-quota-bar">
            <span style={{ width: `${quotaPercent}%` }} />
          </div>
        </div>
        <div className="dragon-tree-actions">
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label="个人设置"
            onClick={() => openSettings()}
          >
            <Settings size={15} />
          </button>
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <span className="dragon-tree-user" title={username || ''}>
            {username || '未登录'}
          </span>
          <button
            type="button"
            className="dragon-tree-icon-btn"
            aria-label="退出登录"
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

  const showTree = viewMode === 'grid' && !isMobile && !embed
  const pathBar = (
    <PathBar
      currentPath={currentPath}
      canGoBack={currentPath !== '/' && currentPath !== DEVICE_ROOT}
      onBack={() => goTo(parentPath(currentPath))}
      onNavigate={goTo}
      isMobile={isMobile}
      homePath={deviceMode ? DEVICE_ROOT : '/'}
      onToggleSource={isAndroidDevice() ? switchSource : undefined}
      searchOpen={searchOpen}
      onSearchOpenChange={setSearchOpen}
      searchInput={searchInput}
      searchActive={searchActive}
      searchLoading={searchQuery.isFetching}
      onSearchInput={(value) => {
        setSearchInput(value)
        if (!value) setActiveSearch(null)
      }}
      onSearchSubmit={submitSearch}
      viewMode={viewMode}
      onViewMode={changeView}
      selectMode={selectMode}
      onToggleSelectMode={toggleSelectMode}
      moreMenu={moreMenu}
      onMoreClick={() => setMobileMoreOpen(true)}
      treeAvailable={viewMode === 'grid' && !isMobile && embed && !deviceMode}
      onToggleTree={() => setTreeOverlayOpen(true)}
      statusText={statusText}
    />
  )

  return (
    <div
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
          {data?.serverOffline && currentPath === '/' && (
            <div className="dragon-offline-banner">
              <span>云盘暂时不可用，可浏览本机存储</span>
              <Button size="small" type="text" onClick={contentRefetch}>
                重试
              </Button>
            </div>
          )}
          {viewMode !== 'chat' && renderContent()}
          {loggedIn && chatMounted && (
            <div className="dragon-chat-keepalive" hidden={viewMode !== 'chat'}>
              {/* 本机路径在服务器上不存在，不作为 AI 的工作目录。 */}
              <ChatApp
                hideHeader
                active={viewMode === 'chat'}
                contextPath={deviceMode ? null : currentPath}
              />
            </div>
          )}
        </div>
      </div>

      {showMobileNav && (
        <MobileViewNav viewMode={viewMode} onChange={changeView} showChat={loggedIn} />
      )}

      {selectedEntries.length > 0 && !contextMenu && !blankMenu && (
        <div className="dragon-selection-bar">
          <span className="dragon-selection-count">已选 {selectedEntries.length} 项</span>
          <Button
            size="small"
            icon={<Copy size={14} />}
            onClick={() => copySelection('copy')}
          >
            复制
          </Button>
          <Button
            size="small"
            icon={<Scissors size={14} />}
            onClick={() => copySelection('cut')}
          >
            剪切
          </Button>
          <Button
            size="small"
            icon={<ClipboardPaste size={14} />}
            disabled={!canUpload || clipboardEntries.length === 0}
            onClick={() => void pasteClipboard()}
          >
            粘贴
          </Button>
          {selectedEntries.every(
            (entry) => !isDevicePath(entry.path) && can('download', entry),
          ) && (
            <Button
              size="small"
              icon={<Archive size={14} />}
              onClick={() => openCompress(selectedEntries)}
            >
              压缩
            </Button>
          )}
          {selectedEntries.length === 1 && (
            <Button
              size="small"
              icon={<MoreHorizontal size={14} />}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                openContextMenu(selectedEntries[0], {
                  clientX: rect.left,
                  clientY: rect.top,
                })
              }}
            >
              更多
            </Button>
          )}
          <Button
            danger
            size="small"
            icon={<Trash2 size={14} />}
            disabled={!canDeleteSelection}
            onClick={confirmBatchDelete}
          >
            删除
          </Button>
          <Button
            size="small"
            icon={<X size={14} />}
            onClick={() => {
              setSelectedRowKeys([])
              setSelectMode(false)
            }}
          >
            取消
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
        title={`解压「${extractEntry?.name ?? ''}」`}
        okText="解压"
        cancelText="取消"
        confirmLoading={archiveBusy}
        onOk={handleExtract}
        onCancel={() => setExtractEntry(null)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ color: 'var(--dragon-muted, #888)' }}>解压到：{currentPath}</div>
          <Input
            value={extractName}
            onChange={(event) => setExtractName(event.target.value)}
            placeholder="解压后的文件夹名称"
            autoFocus
            onPressEnter={handleExtract}
          />
          <Input.Password
            value={extractPassword}
            onChange={(event) => setExtractPassword(event.target.value)}
            placeholder="压缩包密码（没有密码可留空）"
          />
        </div>
      </Modal>

      <Modal
        open={compressTargets !== null}
        title={`压缩 ${compressTargets?.length ?? 0} 项`}
        okText="压缩"
        cancelText="取消"
        confirmLoading={archiveBusy}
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
            placeholder="压缩包名称"
            autoFocus
            onPressEnter={handleCompress}
          />
          <Select
            value={compressFormat}
            onChange={(value) => changeCompressFormat(value as ArchiveFormat)}
            options={[
              { value: 'zip', label: 'ZIP（兼容性最好）' },
              { value: '7z', label: '7Z（压缩率更高）' },
            ]}
          />
          {compressFormat === '7z' && (
            <Input.Password
              value={compressPassword}
              onChange={(event) => setCompressPassword(event.target.value)}
              placeholder="密码（可选）"
            />
          )}
        </div>
      </Modal>

      <Modal
        open={folderOpen}
        title="新建文件夹"
        okText="创建"
        cancelText="取消"
        confirmLoading={busy}
        onOk={handleCreateFolder}
        onCancel={() => setFolderOpen(false)}
      >
        <Input
          value={folderName}
          onChange={(event) => setFolderName(event.target.value)}
          placeholder="文件夹名称"
          autoFocus
          onPressEnter={handleCreateFolder}
        />
      </Modal>

      <Modal
        open={renameEntry !== null}
        title="重命名"
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        onOk={handleRename}
        onCancel={() => setRenameEntry(null)}
      >
        <Input
          value={renameName}
          onChange={(event) => setRenameName(event.target.value)}
          placeholder="新名称"
          autoFocus
          onPressEnter={handleRename}
        />
      </Modal>

      <Drawer
        open={detailEntry !== null}
        title="属性"
        width={420}
        onClose={() => setDetailEntry(null)}
      >
        {detailEntry && (
          <Descriptions
            column={1}
            size="small"
            items={[
              { key: 'name', label: '名称', children: detailEntry.name },
              { key: 'path', label: '路径', children: detailEntry.path },
              { key: 'type', label: '类型', children: typeLabel(detailEntry) },
              {
                key: 'size',
                label: '大小',
                children: detailEntry.type === 'directory' ? '—' : formatBytes(detailEntry.size),
              },
              { key: 'created', label: '创建时间', children: formatDate(detailEntry.created) },
              { key: 'modified', label: '修改时间', children: formatDate(detailEntry.modified) },
              { key: 'readonly', label: '只读', children: detailEntry.readonly ? '是' : '否' },
              {
                key: 'limits',
                label: '权限',
                children: detailEntry.limits.length ? detailEntry.limits.join('、') : '无',
              },
            ]}
          />
        )}
      </Drawer>

      {contextMenu && (
        <>
          <div
            className="dragon-context-backdrop"
            onMouseDown={() => setContextMenu(null)}
            onContextMenu={(event) => event.preventDefault()}
          />
          <div
            className="dragon-context-menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <Menu
              autoFocus
              selectable={false}
              items={buildFileMenu(contextMenu.entry, fileMenuHandlers).items}
              onClick={(info) => {
                buildFileMenu(contextMenu.entry, fileMenuHandlers).onClick(info)
                setContextMenu(null)
              }}
            />
          </div>
        </>
      )}

      {blankMenu && (
        <>
          <div
            className="dragon-context-backdrop"
            onMouseDown={() => setBlankMenu(null)}
            onContextMenu={(event) => event.preventDefault()}
          />
          <div
            className="dragon-context-menu"
            style={{ left: blankMenu.x, top: blankMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <Menu
              autoFocus
              selectable={false}
              items={blankMenuItems}
              onClick={onBlankMenuClick}
            />
          </div>
        </>
      )}

      {embed && treeOverlayOpen && (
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
            <DocumentViewer entry={previewTarget} onClose={closePreview} />
          )}

        {shareEntry && <ShareDialog entry={shareEntry} onClose={() => setShareEntry(null)} />}

        {destination && (
          <DestinationModal
            entry={destination.entry}
            mode={destination.mode}
            rootPath={!loggedIn ? DEVICE_ROOT : undefined}
            onCancel={() => setDestination(null)}
            onConfirm={handleDestination}
          />
        )}
      </Suspense>

      {dragActive && (
        <div className="dragon-drop-overlay">
          <div className="dragon-drop-overlay-box">松开以上传到「{currentPath}」</div>
        </div>
      )}

      <Modal
        open={Boolean(transfer)}
        title={transfer?.title}
        footer={null}
        closable={false}
        maskClosable={false}
        keyboard={false}
      >
        <div className="dragon-transfer-body">
          <div className="dragon-transfer-name" title={transfer?.name}>
            {transfer?.name}
          </div>
          <Progress percent={transfer?.percent ?? 0} status="active" />
          <div className="dragon-transfer-actions">
            <Button size="small" onClick={() => transferAbortRef.current?.abort()}>
              取消
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(apkTask)}
        title="下载安装包"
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
          <div className="dragon-transfer-name">下载完成后会自动打开系统安装器</div>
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

      <PersonalSettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialTab={settingsTab}
        currentPath={currentPath}
        sitePrefill={sitePrefill}
      />
      {serverSettingsOpen && (
        <Suspense fallback={null}>
          <ServerSettingsDrawer
            open={serverSettingsOpen}
            onClose={() => setServerSettingsOpen(false)}
            initialSection={serverSettingsSection}
            backRef={serverSettingsBackRef}
          />
        </Suspense>
      )}
      <UploadPanel />
    </div>
  )
}
