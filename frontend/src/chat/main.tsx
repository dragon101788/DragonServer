import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Spin } from 'antd'
import 'antd/dist/reset.css'
import '../index.css'
import DragonProviders from '../shared/DragonProviders'
import { useAuthStore } from '../stores/auth'
import LoginView from '../views/LoginView'
import ChatApp from './ChatApp'
import i18n from '../i18n'

function ChatRoot() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)

  useEffect(() => {
    hydrate()
  }, [hydrate])

  useEffect(() => {
    document.title = i18n.t('AI 对话 · Dragon')
    if (new URLSearchParams(window.location.search).get('embed') === '1') {
      window.parent?.postMessage({ type: 'dragon-chat:ready' }, '*')
    }
  }, [])

  if (!ready) {
    return (
      <div className="app-boot">
        <Spin size="large" />
      </div>
    )
  }
  if (!token) return <LoginView />
  return <ChatApp />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DragonProviders>
      <ChatRoot />
    </DragonProviders>
  </StrictMode>,
)
