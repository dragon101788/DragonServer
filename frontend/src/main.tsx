import './bootstrapChildWindow'
import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import 'antd/dist/reset.css'
import './index.css'
import './i18n'
import './components/preview/videoPlayer.css'
import App from './App'
import { queryClient } from './queryClient'
import { applyTheme, useUiStore } from './stores/ui'
import { initRemoteStream } from './api/remoteStream'
import { isFramelessDesktopWindow } from './utils/childWindows'

const SEARCH_PARAMS = new URLSearchParams(window.location.search)
const IS_VIDEO_PIP_WINDOW = SEARCH_PARAMS.has('videoPip')
const IS_CHAT_WINDOW = SEARCH_PARAMS.has('chatWindow')
const VideoPipApp = lazy(() =>
  import('./VideoPipApp').then((module) => ({ default: module.VideoPipApp })),
)
const ChatWindowApp = lazy(() =>
  import('./ChatWindowApp').then((module) => ({ default: module.ChatWindowApp })),
)

applyTheme(useUiStore.getState().theme)
// 提前注册远程文件流式预览 Service Worker；不可用时自动回退到整文件 Blob。
void initRemoteStream()

// 只有提供自绘窗口按钮的新版桌面客户端才启用无边框拖拽区，避免旧客户端
// 热更新到新 UI 后路径栏变成拖拽区却没有窗口按钮；
// 旧客户端上的文件夹子窗口使用系统原生边框，不启用拖拽区。
if (isFramelessDesktopWindow()) {
  document.documentElement.classList.add('dragon-frameless-client')
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      {IS_CHAT_WINDOW ? (
        <Suspense fallback={null}>
          <ChatWindowApp />
        </Suspense>
      ) : IS_VIDEO_PIP_WINDOW ? (
        <Suspense fallback={null}>
          <VideoPipApp />
        </Suspense>
      ) : (
        <App />
      )}
    </QueryClientProvider>
  </StrictMode>,
)
