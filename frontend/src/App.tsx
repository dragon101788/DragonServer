import { useEffect, useState } from 'react'
import { Spin } from 'antd'
import { isAndroidDevice } from './api/device'
import { useAuthStore } from './stores/auth'
import DragonProviders from './shared/DragonProviders'
import UiUpdateNotifier from './shared/UiUpdateNotifier'
import LoginView from './views/LoginView'
import DesktopWindowControls from './components/layout/DesktopWindowControls'
import { MusicHost } from './components/music/MusicHost'
import { AppRouter } from './router'
import { p2pClient } from './p2p/client'
import { stopAndroidKeepAlive } from './api/androidKeepAlive'

export default function App() {
  const ready = useAuthStore((state) => state.ready)
  const token = useAuthStore((state) => state.token)
  const hydrate = useAuthStore((state) => state.hydrate)

  const android = isAndroidDevice()
  // 安卓客户端直接进入文件列表：已登录进云盘根，未登录进本机根。
  const [routeReady, setRouteReady] = useState(!android)

  useEffect(() => {
    hydrate()
  }, [hydrate])

  // 登录后自动注册本机为互联节点（在线状态 / 隧道 / 被访问端服务）。
  useEffect(() => {
    if (!ready) return
    if (!token) {
      p2pClient.stop()
      stopAndroidKeepAlive()
      return
    }
    void p2pClient.start().catch(() => {
      /* 失败状态保存在 p2pClient，设置面板可查看并重试 */
    })
  }, [ready, token])

  useEffect(() => {
    if (!android || !ready) return
    const hash = window.location.hash
    if (!hash || hash === '#' || hash === '#/' || hash === '#/_home') {
      window.location.hash = token ? '#/' : '#/_device'
    }
    setRouteReady(true)
  }, [android, ready, token])

  return (
    <DragonProviders>
      <UiUpdateNotifier />
      <MusicHost />
      {!ready || !routeReady ? (
        <div className="app-boot">
          <Spin size="large" />
        </div>
      ) : android || token ? (
        <AppRouter />
      ) : (
        <LoginView />
      )}
      {/* 必须放在页面内容之后：Chromium 的 -webkit-app-region 按 DOM 顺序处理，
          窗口按钮的 no-drag 才能覆盖路径栏/登录背景的 drag，真实鼠标点击才不会被当成标题栏拖拽。 */}
      <DesktopWindowControls />
    </DragonProviders>
  )
}
