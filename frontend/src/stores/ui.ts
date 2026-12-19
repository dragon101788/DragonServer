import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { detectLanguage, LANGUAGE_STORAGE_KEY, type Language } from '../i18n'
import { isDesktop } from '../utils/desktop'
import { onWindowMessage, postWindowMessage } from '../utils/windowBus'

export type ThemeMode = 'light' | 'dark'
export type FileOpenMode = 'auto' | 'single' | 'double'

/** 自动模式下：桌面客户端双击打开，网页单击打开。 */
export function resolveFileOpenMode(mode: FileOpenMode): 'single' | 'double' {
  if (mode === 'auto') return isDesktop() ? 'double' : 'single'
  return mode
}

function systemTheme(): ThemeMode {
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark'
  }
  return 'light'
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
}

interface UiState {
  theme: ThemeMode
  language: Language
  fileOpenMode: FileOpenMode
  /** 是否显示以 . 开头的隐藏文件/目录，默认隐藏。 */
  showHiddenFiles: boolean
  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void
  setLanguage: (language: Language) => void
  setFileOpenMode: (mode: FileOpenMode) => void
  setShowHiddenFiles: (show: boolean) => void
}

export const useUiStore = create<UiState>()(
  persist(
    (set, get) => {
      const broadcast = () => {
        const state = get()
        postWindowMessage({
          type: 'ui',
          state: {
            theme: state.theme,
            language: state.language,
            fileOpenMode: state.fileOpenMode,
            showHiddenFiles: state.showHiddenFiles,
          },
        })
      }
      return {
        theme: systemTheme(),
        language: detectLanguage(),
        fileOpenMode: 'auto',
        showHiddenFiles: false,
        setTheme: (theme) => {
          applyTheme(theme)
          set({ theme })
          broadcast()
        },
        toggleTheme: () => {
          const theme = get().theme === 'dark' ? 'light' : 'dark'
          applyTheme(theme)
          set({ theme })
          broadcast()
        },
        setLanguage: (language) => {
          try {
            window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
          } catch {
            // localStorage 不可用时仍让当前会话生效。
          }
          set({ language })
          broadcast()
        },
        setFileOpenMode: (fileOpenMode) => {
          set({ fileOpenMode })
          broadcast()
        },
        setShowHiddenFiles: (showHiddenFiles) => {
          set({ showHiddenFiles })
          broadcast()
        },
      }
    },
    {
      name: 'dragon.theme',
      onRehydrateStorage: () => (state) => {
        if (state) applyTheme(state.theme)
      },
    },
  ),
)

if (typeof window !== 'undefined') {
  onWindowMessage((message) => {
    if (message.type !== 'ui') return
    const payload = message.state as Partial<UiState> | null
    if (!payload || typeof payload !== 'object') return
    const patch: Partial<UiState> = {}
    if (payload.theme === 'light' || payload.theme === 'dark') patch.theme = payload.theme
    if (payload.language === 'zh' || payload.language === 'en') patch.language = payload.language
    if (
      payload.fileOpenMode === 'auto'
      || payload.fileOpenMode === 'single'
      || payload.fileOpenMode === 'double'
    ) {
      patch.fileOpenMode = payload.fileOpenMode
    }
    if (typeof payload.showHiddenFiles === 'boolean') {
      patch.showHiddenFiles = payload.showHiddenFiles
    }
    if (!Object.keys(patch).length) return
    const next = { ...useUiStore.getState(), ...patch }
    const current = useUiStore.getState()
    if (
      next.theme === current.theme
      && next.language === current.language
      && next.fileOpenMode === current.fileOpenMode
      && next.showHiddenFiles === current.showHiddenFiles
    ) {
      return
    }
    if (patch.theme) applyTheme(patch.theme)
    if (patch.language) {
      try {
        window.localStorage.setItem(LANGUAGE_STORAGE_KEY, patch.language)
      } catch {
        /* ignore */
      }
    }
    // 直接 setState 保留动作函数，persist 中间件会同步写入 localStorage；不再次广播避免回环。
    useUiStore.setState(patch)
  })
}
