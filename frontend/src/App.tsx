import { useEffect } from 'react'
import { Spin } from 'antd'
import { useAuthStore } from './stores/auth'
import DragonProviders from './shared/DragonProviders'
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
    <DragonProviders>
      {!ready ? (
        <div className="app-boot">
          <Spin size="large" />
        </div>
      ) : token ? (
        <AppRouter />
      ) : (
        <LoginView />
      )}
    </DragonProviders>
  )
}
