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
  Breadcrumb,
  Button,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Input,
  Menu,
  Modal,
  Result,
  Segmented,
  Select,
  Skeleton,
  Table,
  Tooltip,
  Typography,
} from 'antd'
import type { InputRef, TableColumnsType } from 'antd'
import {
  ArrowLeft,
  ArrowUpDown,
  FolderPlus,
  Images,
  LayoutGrid,
  List,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react'
import {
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
} from '../api/webdav'
import type { Entry } from '../api/types'
import { useFilesStore, type SortKey, type ViewMode } from '../stores/files'
import { useUploadStore } from '../stores/uploads'
import { FileThumb } from '../components/common/FileThumb'
import { FileActions } from '../components/files/FileActions'
import { buildFileMenu } from '../components/files/fileMenu'
import { PhotoWall } from '../components/files/PhotoWall'
import { VirtualFileGrid } from '../components/files/VirtualFileGrid'
import { UploadPanel } from '../components/upload/UploadPanel'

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
import { can } from '../utils/permissions'
import { formatBytes, formatDate, typeLabel } from '../utils/format'
import { isLightboxMedia, isVideoPreview } from '../utils/preview'

const directoryInputProps = {
  webkitdirectory: '',
  directory: '',
} as unknown as InputHTMLAttributes<HTMLInputElement>

export default function FilesView() {
  const params = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const queryClient = useQueryClient()
  const { message, modal } = AntdApp.useApp()
  const currentPath = normalizePath(params['*'] || '')
  const previewName = searchParams.get('preview')

  const viewMode = useFilesStore((state) => state.viewMode)
  const sortKey = useFilesStore((state) => state.sortKey)
  const sortAsc = useFilesStore((state) => state.sortAsc)
  const setViewMode = useFilesStore((state) => state.setViewMode)
  const setSortKey = useFilesStore((state) => state.setSortKey)
  const toggleSortAsc = useFilesStore((state) => state.toggleSortAsc)
  const addFiles = useUploadStore((state) => state.addFiles)

  const [selectedRowKeys, setSelectedRowKeys] = useState<Key[]>([])
  const [folderOpen, setFolderOpen] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [renameEntry, setRenameEntry] = useState<Entry | null>(null)
  const [renameName, setRenameName] = useState('')
  const [detailEntry, setDetailEntry] = useState<Entry | null>(null)
  const [previewEntry, setPreviewEntry] = useState<Entry | null>(null)
  const [viewerPipActive, setViewerPipActive] = useState(false)
  const [shareEntry, setShareEntry] = useState<Entry | null>(null)
  const [activeEntry, setActiveEntry] = useState<Entry | null>(null)
  const [contextMenu, setContextMenu] = useState<{ entry: Entry; x: number; y: number } | null>(
    null,
  )
  const [destination, setDestination] = useState<{ entry: Entry; mode: 'move' | 'copy' } | null>(
    null,
  )
  const [searchInput, setSearchInput] = useState('')
  const [activeSearch, setActiveSearch] = useState<{ term: string; path: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [fileAreaHeight, setFileAreaHeight] = useState(480)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const fileAreaRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<InputRef>(null)

  useEffect(() => {
    const element = fileAreaRef.current
    if (!element) return
    const observer = new ResizeObserver((records) => {
      const height = records[0]?.contentRect.height ?? element.clientHeight
      setFileAreaHeight(Math.max(240, Math.round(height)))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['dir', currentPath],
    queryFn: ({ signal }) => listDirectory(currentPath, signal),
  })
  const quotaQuery = useQuery({
    queryKey: ['quota'],
    queryFn: getQuota,
    staleTime: 60_000,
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
    // 搜索最多展示 500 条；普通目录不截断，交给虚拟滚动处理。
    const list = searchActive ? [...source].slice(0, 500) : [...source]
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
  }, [data?.entries, searchActive, searchQuery.data, sortAsc, sortKey])

  const contentLoading = searchActive ? searchQuery.isLoading : isLoading
  const contentFetching = searchActive ? searchQuery.isFetching : isFetching
  const contentError = searchActive ? searchQuery.isError : isError
  const contentErrorMessage = searchActive ? searchQuery.error : error
  const contentRefetch = () => {
    if (searchActive) {
      void searchQuery.refetch()
    } else {
      void refetch()
    }
  }

  const goTo = useCallback(
    (path: string) => {
      setSelectedRowKeys([])
      setActiveSearch(null)
      setSearchInput('')
      if (!viewerPipActive) {
        setPreviewEntry(null)
      }
      setActiveEntry(null)
      setContextMenu(null)
      navigate(`/${encodePath(path)}`)
    },
    [navigate, viewerPipActive],
  )

  const sharedPreviewEntry = useMemo(() => {
    if (!previewName) return null
    return entries.find((entry) => entry.type === 'file' && entry.name === previewName) ?? null
  }, [entries, previewName])

  const previewTarget = previewEntry ?? sharedPreviewEntry

  const openEntry = (entry: Entry) => {
    setActiveEntry(entry)
    if (entry.type === 'directory') {
      goTo(entry.path)
    } else {
      setPreviewEntry(entry)
    }
  }

  const closePreview = () => {
    setPreviewEntry(null)
    setViewerPipActive(false)
    if (previewName) {
      const next = new URLSearchParams(searchParams)
      next.delete('preview')
      setSearchParams(next, { replace: true })
    }
  }

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['dir', currentPath] })
    void queryClient.invalidateQueries({ queryKey: ['quota'] })
  }, [currentPath, queryClient])

  const canUpload = data?.self ? can('upload', data.self) : false
  const visibleSelectedKeys = selectedRowKeys.filter((key) =>
    entries.some((entry) => entry.path === key),
  )
  const selectedEntries = entries.filter((entry) => selectedRowKeys.includes(entry.path))
  const canDeleteSelection =
    selectedEntries.length > 0 && selectedEntries.every((entry) => can('delete', entry))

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
    download(entry.path)
  }

  const openMove = (entry: Entry) => setDestination({ entry, mode: 'move' })
  const openCopy = (entry: Entry) => setDestination({ entry, mode: 'copy' })

  const handleDestination = async (destinationDir: string) => {
    if (!destination) return
    const { entry, mode } = destination
    const target = joinPath(destinationDir, entry.name)
    try {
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

  const openContextMenu = (entry: Entry, event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault()
    setActiveEntry(entry)
    setSelectedRowKeys((keys) => (keys.includes(entry.path) ? keys : [entry.path]))
    const width = 210
    const height = 360
    setContextMenu({
      entry,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)),
    })
  }

  const fileMenuHandlers = {
    onOpen: openEntry,
    onPreview: setPreviewEntry,
    onDownload: handleDownload,
    onRename: openRename,
    onMove: openMove,
    onCopy: openCopy,
    onShare: setShareEntry,
    onDelete: confirmDelete,
    onProperties: setDetailEntry,
  }

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [contextMenu])

  const shortcutContext = useRef({
    entries,
    selectedEntries,
    activeEntry,
    contextMenu,
    currentPath,
    searchActive,
    modalOpen: Boolean(
      folderOpen || renameEntry || detailEntry || previewTarget || shareEntry || destination,
    ),
    openEntry,
    openRename,
    confirmDelete,
    confirmBatchDelete,
    goTo,
  })
  useEffect(() => {
    shortcutContext.current = {
      entries,
      selectedEntries,
      activeEntry,
      contextMenu,
      currentPath,
      searchActive,
      modalOpen: Boolean(
        folderOpen || renameEntry || detailEntry || previewTarget || shareEntry || destination,
      ),
      openEntry,
      openRename,
      confirmDelete,
      confirmBatchDelete,
      goTo,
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
        if (context.contextMenu) {
          event.preventDefault()
          setContextMenu(null)
          return
        }
        if (context.modalOpen || isTypingTarget(event.target)) return
        if (context.selectedEntries.length) {
          event.preventDefault()
          setSelectedRowKeys([])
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

      if (context.contextMenu) return
      if (context.modalOpen) return

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        searchInputRef.current?.focus()
        return
      }

      if (isTypingTarget(event.target)) return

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

  const breadcrumbItems = useMemo(() => {
    const segments = currentPath.split('/').filter(Boolean)
    const items: { title: React.ReactNode }[] = [
      {
        title: (
          <Typography.Link onClick={() => goTo('/')} style={{ fontSize: 13 }}>
            我的文件
          </Typography.Link>
        ),
      },
    ]

    let accumulated = ''
    segments.forEach((segment, index) => {
      accumulated += `/${segment}`
      const target = accumulated
      const isLast = index === segments.length - 1
      items.push({
        title: isLast ? (
          <span style={{ fontSize: 13 }}>{segment}</span>
        ) : (
          <Typography.Link onClick={() => goTo(target)} style={{ fontSize: 13 }}>
            {segment}
          </Typography.Link>
        ),
      })
    })

    return items
  }, [currentPath, goTo])

  const contextMenuData = contextMenu
    ? buildFileMenu(contextMenu.entry, fileMenuHandlers)
    : null

  const columns: TableColumnsType<Entry> = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (_, entry) => (
        <button type="button" className="dragon-file-name" onClick={() => openEntry(entry)}>
          <FileThumb
            entry={entry}
            size={256}
            iconSize={18}
            className="dragon-thumb-small"
          />
          <span className="name-text">{entry.name}</span>
        </button>
      ),
    },
    ...(searchActive
      ? [
          {
            title: '位置',
            key: 'location',
            width: 220,
            render: (_: unknown, entry: Entry) => (
              <span style={{ fontSize: 12, color: '#64748b' }}>{dirname(entry.path)}</span>
            ),
          },
        ]
      : []),
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 110,
      render: (size: number, entry) => (entry.type === 'directory' ? '—' : formatBytes(size)),
    },
    {
      title: '修改时间',
      dataIndex: 'modified',
      key: 'modified',
      width: 190,
      render: (value: string) => formatDate(value),
    },
    {
      title: '类型',
      key: 'type',
      width: 110,
      render: (_, entry) => typeLabel(entry),
    },
    {
      title: '',
      key: 'actions',
      width: 56,
      render: (_, entry) => (
        <FileActions entry={entry} {...fileMenuHandlers} />
      ),
    },
  ]

  const renderContent = () => {
    if (contentError) {
      return (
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
      )
    }

    if (contentLoading) {
      return (
        <div style={{ padding: 24 }}>
          <Skeleton active paragraph={{ rows: 6 }} />
        </div>
      )
    }

    if (!entries.length) {
      return (
        <div style={{ padding: 48 }}>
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
          onOpen={openEntry}
          onContextMenu={openContextMenu}
          renderActions={(entry) => (
            <FileActions className="dragon-photo-action" entry={entry} {...fileMenuHandlers} />
          )}
        />
      )
    }

    if (viewMode === 'grid') {
      return (
        <VirtualFileGrid
          entries={entries}
          activePath={activeEntry?.path}
          onOpen={openEntry}
          onContextMenu={openContextMenu}
          renderActions={(entry) => (
            <FileActions className="dragon-card-action" entry={entry} {...fileMenuHandlers} />
          )}
        />
      )
    }

    return (
      <Table<Entry>
        virtual
        rowKey="path"
        columns={columns}
        dataSource={entries}
        pagination={false}
        size="middle"
        scroll={{ x: 760, y: Math.max(240, fileAreaHeight - 56) }}
        onRow={(entry) => ({
          onClick: () => setActiveEntry(entry),
          onContextMenu: (event) => openContextMenu(entry, event),
        })}
        rowClassName={(entry) =>
          entry.path === activeEntry?.path ? 'dragon-row-active' : ''
        }
        rowSelection={{
          columnWidth: 44,
          selectedRowKeys: visibleSelectedKeys,
          onChange: (keys) => setSelectedRowKeys(keys),
          preserveSelectedRowKeys: true,
        }}
      />
    )
  }

  return (
    <div
      className="dragon-panel"
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragActive(false)
      }}
      onDrop={onDrop}
    >
      <div className="dragon-toolbar">
        {currentPath !== '/' && (
          <Button
            type="text"
            aria-label="返回上级目录"
            icon={<ArrowLeft size={16} />}
            onClick={() => goTo(dirname(currentPath))}
          />
        )}
        <Breadcrumb className="dragon-breadcrumb" items={breadcrumbItems} />
        <Tooltip title="递归搜索当前目录，目录很大时可能较慢">
          <Input.Search
            ref={searchInputRef}
            className="dragon-search"
            value={searchInput}
            allowClear
            placeholder="在当前目录搜索…"
            onChange={(event) => {
              setSearchInput(event.target.value)
              if (!event.target.value) setActiveSearch(null)
            }}
            onSearch={(value) => {
              const term = value.trim()
              if (!term) {
                setActiveSearch(null)
                return
              }
              setActiveSearch({ term, path: currentPath })
            }}
            loading={searchActive && searchQuery.isFetching}
            style={{ width: 220, minWidth: 160 }}
          />
        </Tooltip>
        <div className="dragon-toolbar-spacer" />

        {selectedEntries.length > 0 ? (
          <>
            <span style={{ fontSize: 12, color: '#6b7280' }}>
              已选 {selectedEntries.length} 项
            </span>
            <Button
              danger
              icon={<Trash2 size={15} />}
              disabled={!canDeleteSelection}
              onClick={confirmBatchDelete}
            >
              删除
            </Button>
            <Button onClick={() => setSelectedRowKeys([])}>取消选择</Button>
          </>
        ) : (
          <>
            <Dropdown.Button
              type="primary"
              icon={<Upload size={16} />}
              disabled={!canUpload}
              onClick={openUpload}
              menu={{
                items: [{ key: 'folder', label: '上传文件夹' }],
                onClick: ({ key }) => {
                  if (key === 'folder') openFolderUpload()
                },
              }}
            >
              上传文件
            </Dropdown.Button>
            <Button icon={<FolderPlus size={16} />} disabled={!canUpload} onClick={openNewFolder}>
              新建文件夹
            </Button>
          </>
        )}

        <Select<SortKey>
          value={sortKey}
          onChange={setSortKey}
          style={{ width: 118 }}
          options={[
            { value: 'name', label: '按名称' },
            { value: 'modified', label: '按修改时间' },
            { value: 'size', label: '按大小' },
          ]}
        />
        <Tooltip title={sortAsc ? '升序' : '降序'}>
          <Button
            aria-label="切换排序方向"
            icon={<ArrowUpDown size={16} />}
            onClick={toggleSortAsc}
          />
        </Tooltip>
        <Segmented<ViewMode>
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: 'list', icon: <List size={15} />, title: '列表' },
            { value: 'grid', icon: <LayoutGrid size={15} />, title: '网格' },
            { value: 'photos', icon: <Images size={15} />, title: '照片墙' },
          ]}
        />
        <Tooltip title="刷新">
          <Button
            aria-label="刷新"
            icon={<RefreshCw size={16} />}
            loading={contentFetching}
            onClick={contentRefetch}
          />
        </Tooltip>
      </div>

      <div className="dragon-file-area" ref={fileAreaRef}>
        {renderContent()}
      </div>

      <div className="dragon-statusbar">
        <span>
          {searchActive ? `搜索结果 ${entries.length} 项` : `共 ${entries.length} 项`}
          {searchActive && (searchQuery.data?.length ?? 0) > 500 ? '（最多显示 500 项）' : ''}
        </span>
        <span>
          {searchActive
            ? `搜索：${effectiveSearch?.term ?? ''}（${currentPath}）`
            : `当前目录：${currentPath}`}
        </span>
        <span style={{ marginLeft: 'auto' }}>
          {quotaQuery.data ? `可用 ${formatBytes(quotaQuery.data.available)}` : ''}
        </span>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={onFileInputChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        hidden
        {...directoryInputProps}
        onChange={onFileInputChange}
      />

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

      {contextMenu && contextMenuData && (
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
              items={contextMenuData.items}
              onClick={(info) => {
                contextMenuData.onClick(info)
                setContextMenu(null)
              }}
            />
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

      <UploadPanel />
    </div>
  )
}
