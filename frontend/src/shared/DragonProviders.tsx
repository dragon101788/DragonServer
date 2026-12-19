import { useEffect, type ReactNode } from 'react'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import enUS from 'antd/locale/en_US'
import zhCN from 'antd/locale/zh_CN'
import { useTranslation } from 'react-i18next'
import { applyDocumentLanguage } from '../i18n'
import { useUiStore } from '../stores/ui'
import TurnNoticeToast from '../chat/TurnNoticeToast'
import { isFramelessDesktopWindow } from '../utils/childWindows'

export default function DragonProviders({ children }: { children: ReactNode }) {
  const mode = useUiStore((state) => state.theme)
  const language = useUiStore((state) => state.language)
  const { i18n } = useTranslation()
  // 桌面客户端自绘标题栏占顶部 36px：通知/提示下移，避免盖住右上角窗口按钮。
  const frameless = typeof window !== 'undefined' && isFramelessDesktopWindow()
  const android = typeof window !== 'undefined' && Boolean(window.DragonAndroid)
  let floatTop: number | undefined
  if (frameless) {
    floatTop = 44
  } else if (android) {
    // Android edge-to-edge 下 WebView 顶部被系统状态栏覆盖，toast/通知需下移到状态栏下方。
    let statusBarHeight = 0
    try {
      statusBarHeight = Number(window.DragonAndroid?.getStatusBarHeight?.() || 0)
    } catch {
      statusBarHeight = 0
    }
    if (!Number.isFinite(statusBarHeight) || statusBarHeight < 0) statusBarHeight = 0
    floatTop = Math.round(Math.max(64, statusBarHeight + 16))
  }
  const floatOffset = floatTop !== undefined ? { top: floatTop } : undefined

  useEffect(() => {
    document.documentElement.dataset.theme = mode
    document.documentElement.style.colorScheme = mode
  }, [mode])

  useEffect(() => {
    applyDocumentLanguage(language)
    if (i18n.language !== language) void i18n.changeLanguage(language)
  }, [language, i18n])

  return (
    <ConfigProvider
      locale={language === 'en' ? enUS : zhCN}
      theme={{
        algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: '#165DFF',
          colorBgLayout: mode === 'dark' ? '#0f1419' : '#f5f6f8',
          colorBgContainer: mode === 'dark' ? '#1a2027' : '#ffffff',
          colorBorder: mode === 'dark' ? '#2a323d' : '#e5e7eb',
          borderRadius: 10,
          fontSize: 14,
        },
      }}
    >
      <AntdApp message={floatOffset} notification={floatOffset}>
        {children}
        <TurnNoticeToast />
      </AntdApp>
    </ConfigProvider>
  )
}
