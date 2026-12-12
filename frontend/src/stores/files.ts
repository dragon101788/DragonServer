import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ViewMode = 'list' | 'grid' | 'photos' | 'chat'
export type SortKey = 'name' | 'modified' | 'size'

interface FilesState {
  viewMode: ViewMode
  sortKey: SortKey
  sortAsc: boolean
  photoGap: number
  photoWidth: number
  setViewMode: (mode: ViewMode) => void
  setSortKey: (key: SortKey) => void
  toggleSortAsc: () => void
  setPhotoGap: (gap: number) => void
  setPhotoWidth: (width: number) => void
}

export const useFilesStore = create<FilesState>()(
  persist(
    (set) => ({
      viewMode: 'list',
      sortKey: 'name',
      sortAsc: true,
      photoGap: 0,
      photoWidth: 190,
      setViewMode: (viewMode) => set({ viewMode }),
      setSortKey: (sortKey) => set({ sortKey }),
      toggleSortAsc: () => set((state) => ({ sortAsc: !state.sortAsc })),
      setPhotoGap: (photoGap) => set({ photoGap }),
      setPhotoWidth: (photoWidth) => set({ photoWidth }),
    }),
    {
      name: 'dragon.files',
      partialize: (state) => ({
        viewMode: state.viewMode,
        sortKey: state.sortKey,
        sortAsc: state.sortAsc,
        photoGap: state.photoGap,
        photoWidth: state.photoWidth,
      }),
    },
  ),
)
