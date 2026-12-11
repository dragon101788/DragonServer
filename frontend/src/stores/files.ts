import { create } from 'zustand'

export type ViewMode = 'list' | 'grid' | 'photos'
export type SortKey = 'name' | 'modified' | 'size'

interface FilesState {
  viewMode: ViewMode
  sortKey: SortKey
  sortAsc: boolean
  setViewMode: (mode: ViewMode) => void
  setSortKey: (key: SortKey) => void
  toggleSortAsc: () => void
}

export const useFilesStore = create<FilesState>((set) => ({
  viewMode: 'list',
  sortKey: 'name',
  sortAsc: true,
  setViewMode: (viewMode) => set({ viewMode }),
  setSortKey: (sortKey) => set({ sortKey }),
  toggleSortAsc: () => set((state) => ({ sortAsc: !state.sortAsc })),
}))
