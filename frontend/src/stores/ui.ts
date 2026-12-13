import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { detectLanguage, LANGUAGE_STORAGE_KEY, type Language } from '../i18n'

export type ThemeMode = 'light' | 'dark'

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
  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void
  setLanguage: (language: Language) => void
}

export const useUiStore = create<UiState>()(
  persist(
    (set, get) => ({
      theme: systemTheme(),
      language: detectLanguage(),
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
    }),
    {
      name: 'dragon.theme',
      onRehydrateStorage: () => (state) => {
        if (state) applyTheme(state.theme)
      },
    },
  ),
)
