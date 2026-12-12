import { useEffect, type ReactNode } from 'react'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useUiStore } from '../stores/ui'

export default function DragonProviders({ children }: { children: ReactNode }) {
  const mode = useUiStore((state) => state.theme)

  useEffect(() => {
    document.documentElement.dataset.theme = mode
    document.documentElement.style.colorScheme = mode
  }, [mode])

  return (
    <ConfigProvider
      locale={zhCN}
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
      <AntdApp>{children}</AntdApp>
    </ConfigProvider>
  )
}
