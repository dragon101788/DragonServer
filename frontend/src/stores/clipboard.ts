import { create } from 'zustand'
import type { Entry } from '../api/types'

export type ClipboardMode = 'copy' | 'cut'

interface ClipboardState {
  mode: ClipboardMode
  entries: Entry[]
  sourcePath: string
  setClipboard: (mode: ClipboardMode, entries: Entry[], sourcePath: string) => void
  clear: () => void
}

export const useClipboardStore = create<ClipboardState>((set) => ({
  mode: 'copy',
  entries: [],
  sourcePath: '/',
  setClipboard: (mode, entries, sourcePath) =>
    set({ mode, entries: [...entries], sourcePath }),
  clear: () => set({ mode: 'copy', entries: [], sourcePath: '/' }),
}))
