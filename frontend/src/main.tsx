import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import 'antd/dist/reset.css'
import './index.css'
import './i18n'
import App from './App'
import { queryClient } from './queryClient'
import { applyTheme, useUiStore } from './stores/ui'
import { initRemoteStream } from './api/remoteStream'

applyTheme(useUiStore.getState().theme)
// 提前注册远程文件流式预览 Service Worker；不可用时自动回退到整文件 Blob。
void initRemoteStream()

// 只有提供自绘窗口按钮的新版桌面客户端才启用无边框拖拽区，避免旧客户端
// 热更新到新 UI 后路径栏变成拖拽区却没有窗口按钮。
if (typeof window.dragonDesktop?.minimizeWindow === 'function') {
  document.documentElement.classList.add('dragon-frameless-client')
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
