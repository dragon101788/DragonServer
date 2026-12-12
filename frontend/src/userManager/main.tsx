import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Spin } from 'antd'
import { QueryClientProvider } from '@tanstack/react-query'
import 'antd/dist/reset.css'
import '../index.css'
import './userManager.css'
import DragonProviders from '../shared/DragonProviders'
import { queryClient } from '../queryClient'
import { useAuthStore } from '../stores/auth'
import LoginView from '../views/LoginView'
import UserManagerApp from './UserManagerApp'

function UserManagerRoot() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)

  useEffect(() => {
    hydrate()
  }, [hydrate])

  useEffect(() => {
    document.title = '用户管理 · Dragon'
  }, [])

  if (!ready) {
    return (
      <div className="app-boot">
        <Spin size="large" />
      </div>
    )
  }
  if (!token) return <LoginView />
  return <UserManagerApp />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DragonProviders>
      <QueryClientProvider client={queryClient}>
        <UserManagerRoot />
      </QueryClientProvider>
    </DragonProviders>
  </StrictMode>,
)
