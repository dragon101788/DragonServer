import { useEffect } from 'react'
import { App as AntdApp, ConfigProvider, Spin, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useAuthStore } from './stores/auth'
import LoginView from './views/LoginView'
import { AppRouter } from './router'

export default function App() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)

  useEffect(() => {
    hydrate()
  }, [hydrate])

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: theme.defaultAlgorithm,
        token: {
          colorPrimary: '#165DFF',
          colorBgLayout: '#f5f6f8',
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
