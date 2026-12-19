import { useEffect } from 'react'
import { Spin } from 'antd'
import DragonProviders from './shared/DragonProviders'
import DesktopWindowControls from './components/layout/DesktopWindowControls'
import { useAuthStore } from './stores/auth'
import LoginView from './views/LoginView'
import ChatApp from './chat/ChatApp'

/**
 * 独立 AI 对话子窗口（dragon://ui/?chatWindow=1[&conv=<id>|&new=1]）。
 * 一个窗口只承载一份 ChatApp；每个窗口可打开不同对话，也可在任意屏幕独立摆放。
 */
function ChatWindowRoot() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)

  useEffect(() => {
    hydrate()
  }, [hydrate])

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

export function ChatWindowApp() {
  return (
    <DragonProviders>
      <ChatWindowRoot />
      <DesktopWindowControls />
    </DragonProviders>
  )
}
