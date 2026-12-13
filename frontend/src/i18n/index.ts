import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from './zh'
import en from './en'

export type Language = 'zh' | 'en'

export const LANGUAGE_STORAGE_KEY = 'dragon.language'

/** 已保存的语言优先；否则按浏览器语言选择中/英。 */
export function detectLanguage(): Language {
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
    if (saved === 'zh' || saved === 'en') return saved
  } catch {
    // 隐私模式等场景下 localStorage 不可用，继续按浏览器判断。
  }
  const browser = (navigator.language || 'zh').toLowerCase()
  return browser.startsWith('zh') ? 'zh' : 'en'
}

export function applyDocumentLanguage(language: Language): void {
  document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN'
}

void i18n.use(initReactI18next).init({
  resources: {
    zh: { translation: zh },
    en: { translation: en },
  },
  lng: detectLanguage(),
  fallbackLng: 'zh',
  interpolation: { escapeValue: false },
  // 允许翻译键里出现点号/冒号（例如文件名、URL 片段）。
  keySeparator: false,
  nsSeparator: false,
  returnNull: false,
})

applyDocumentLanguage(i18n.language === 'en' ? 'en' : 'zh')

export default i18n
