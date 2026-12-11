import { useEffect } from 'react'
import { App as AntdApp, ConfigProvider, Spin, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useAuthStore } from './stores/auth'
import { useUiStore } from './stores/ui'
import LoginView from './views/LoginView'
import { AppRouter } from './router'

export default function App() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)
  const mode = useUiStore((state) => state.theme)

  useEffect(() => {
    hydrate()
  }, [hydrate])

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
      <AntdApp>
        {!ready ? (
          <div className="app-boot">
            <Spin size="large" />
          </div>
        ) : token ? (
          <AppRouter />
        ) : (
          <LoginView />
        )}
      </AntdApp>
    </ConfigProvider>
  )
}
