import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { detectLanguage, LANGUAGE_STORAGE_KEY, type Language } from '../i18n'
import { isDesktop } from '../utils/desktop'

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
    (set, get) => ({
      theme: systemTheme(),
      language: detectLanguage(),
      fileOpenMode: 'auto',
      showHiddenFiles: false,
      setTheme: (theme) => {
        applyTheme(theme)
        set({ theme })
      },
      toggleTheme: () => {
        const theme = get().theme === 'dark' ? 'light' : 'dark'
        applyTheme(theme)
        set({ theme })
      },
      setLanguage: (language) => {
        try {
          window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
        } catch {
          // localStorage 不可用时仍让当前会话生效。
        }
        set({ language })
      },
      setFileOpenMode: (fileOpenMode) => set({ fileOpenMode }),
      setShowHiddenFiles: (showHiddenFiles) => set({ showHiddenFiles }),
    }),
    {
      name: 'dragon.theme',
      onRehydrateStorage: () => (state) => {
        if (state) applyTheme(state.theme)
      },
    },
  ),
)
