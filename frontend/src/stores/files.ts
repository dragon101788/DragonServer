import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { DEVICE_ROOT } from '../api/device'

export type ViewMode = 'list' | 'grid' | 'photos' | 'chat' | 'inbox'
export type SortKey = 'name' | 'modified' | 'size'

export type FileLayout = 'list' | 'grid' | 'photos'
export type FilePlatform = 'desktop' | 'mobile'

interface FilesState {
  /** 桌面端当前视图（兼容旧字段）。 */
  viewMode: ViewMode
  /** 移动端当前视图，与桌面端偏好分开保存。 */
  mobileViewMode: ViewMode
  /** 桌面端是否显示目录树侧栏。 */
  treeVisible: boolean
  sortKey: SortKey
  sortAsc: boolean
  photoGap: number
  photoWidth: number
  /** 最近一次浏览本机/云盘的位置，切换来源时回到原目录。 */
  lastDevicePath: string
  lastCloudPath: string
  setViewMode: (mode: ViewMode, platform?: FilePlatform) => void
  setTreeVisible: (visible: boolean) => void
  toggleTreeVisible: () => void
  setSortKey: (key: SortKey) => void
  toggleSortAsc: () => void
  setPhotoGap: (gap: number) => void
  setPhotoWidth: (width: number) => void
  setSourcePath: (source: 'device' | 'cloud', path: string) => void
}

export const useFilesStore = create<FilesState>()(
  persist(
    (set) => ({
      viewMode: 'list',
      mobileViewMode: 'grid',
      treeVisible: true,
      sortKey: 'name',
      sortAsc: true,
      photoGap: 0,
      photoWidth: 190,
      lastDevicePath: DEVICE_ROOT,
      lastCloudPath: '/',
      setViewMode: (viewMode, platform = 'desktop') =>
        set(platform === 'mobile' ? { mobileViewMode: viewMode } : { viewMode }),
      setTreeVisible: (treeVisible) => set({ treeVisible }),
      toggleTreeVisible: () => set((state) => ({ treeVisible: !state.treeVisible })),
      setSortKey: (sortKey) => set({ sortKey }),
      toggleSortAsc: () => set((state) => ({ sortAsc: !state.sortAsc })),
      setPhotoGap: (photoGap) => set({ photoGap }),
      setPhotoWidth: (photoWidth) => set({ photoWidth }),
      setSourcePath: (source, path) =>
        set(source === 'device' ? { lastDevicePath: path } : { lastCloudPath: path }),
    }),
    {
      name: 'dragon.files',
      partialize: (state) => ({
        viewMode: state.viewMode,
        mobileViewMode: state.mobileViewMode,
        treeVisible: state.treeVisible,
        sortKey: state.sortKey,
        sortAsc: state.sortAsc,
        photoGap: state.photoGap,
        photoWidth: state.photoWidth,
        lastDevicePath: state.lastDevicePath,
        lastCloudPath: state.lastCloudPath,
      }),
    },
  ),
)
