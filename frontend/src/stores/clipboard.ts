import { create } from 'zustand'
import type { Entry } from '../api/types'
import { onWindowMessage, postWindowMessage } from '../utils/windowBus'

export type ClipboardMode = 'copy' | 'cut'

interface ClipboardState {
  mode: ClipboardMode
  entries: Entry[]
  sourcePath: string
  setClipboard: (mode: ClipboardMode, entries: Entry[], sourcePath: string) => void
  clear: () => void
}

const CLIPBOARD_STORAGE_KEY = 'dragon.clipboard.v1'

interface ClipboardSnapshot {
  mode: ClipboardMode
  entries: Entry[]
  sourcePath: string
}

function normalizeSnapshot(raw: unknown): ClipboardSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Partial<ClipboardSnapshot>
  if (value.mode !== 'copy' && value.mode !== 'cut') return null
  if (!Array.isArray(value.entries)) return null
  const entries = value.entries.filter(
    (entry): entry is Entry =>
      Boolean(entry)
      && typeof entry === 'object'
      && typeof (entry as Entry).path === 'string'
      && typeof (entry as Entry).name === 'string',
  )
  return {
    mode: value.mode,
    entries,
    sourcePath: typeof value.sourcePath === 'string' ? value.sourcePath : '/',
  }
}

function loadSnapshot(): ClipboardSnapshot | null {
  try {
    const raw = window.localStorage.getItem(CLIPBOARD_STORAGE_KEY)
    if (!raw) return null
    return normalizeSnapshot(JSON.parse(raw))
  } catch {
    return null
  }
}

function persistSnapshot(snapshot: ClipboardSnapshot): void {
  try {
    if (!snapshot.entries.length) {
      window.localStorage.removeItem(CLIPBOARD_STORAGE_KEY)
      return
    }
    window.localStorage.setItem(CLIPBOARD_STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    /* 隐私模式/配额满时忽略 */
  }
}

const initialSnapshot = typeof window !== 'undefined' ? loadSnapshot() : null

export const useClipboardStore = create<ClipboardState>((set) => ({
  mode: initialSnapshot?.mode || 'copy',
  entries: initialSnapshot?.entries || [],
  sourcePath: initialSnapshot?.sourcePath || '/',
  setClipboard: (mode, entries, sourcePath) => {
    const snapshot: ClipboardSnapshot = { mode, entries: [...entries], sourcePath }
    persistSnapshot(snapshot)
    set(snapshot)
    // 多窗口对拷：同一剪贴板在所有窗口间实时同步（复制/剪切 -> 另一个文件夹窗口直接粘贴）。
    postWindowMessage({ type: 'clipboard', state: snapshot })
  },
  clear: () => {
    const snapshot: ClipboardSnapshot = { mode: 'copy', entries: [], sourcePath: '/' }
    persistSnapshot(snapshot)
    set(snapshot)
    postWindowMessage({ type: 'clipboard', state: snapshot })
  },
}))

if (typeof window !== 'undefined') {
  onWindowMessage((message) => {
    if (message.type !== 'clipboard') return
    const snapshot = normalizeSnapshot(message.state)
    if (!snapshot) return
    persistSnapshot(snapshot)
    const current = useClipboardStore.getState()
    const same =
      current.mode === snapshot.mode
      && current.sourcePath === snapshot.sourcePath
      && current.entries.length === snapshot.entries.length
      && current.entries.every(
        (entry, index) => entry.path === snapshot.entries[index]?.path,
      )
    if (same) return
    useClipboardStore.setState(snapshot)
  })
}
