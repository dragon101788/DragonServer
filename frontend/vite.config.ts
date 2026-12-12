import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxyTarget = env.VITE_PROXY_TARGET || 'http://127.0.0.1:8800'

  return {
    base: '/files/',
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': { target: proxyTarget, changeOrigin: true, ws: true },
        '/WEBDAV': { target: proxyTarget, changeOrigin: true },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      rolldownOptions: {
        input: {
          files: resolve(process.cwd(), 'index.html'),
          chat: resolve(process.cwd(), 'chat.html'),
          userManager: resolve(process.cwd(), 'userManager.html'),
        },
        output: {
          manualChunks(id: string) {
            const path = id.replace(/\\/g, '/')
            if (!path.includes('/node_modules/')) return undefined
            if (
              path.includes('/node_modules/react/') ||
              path.includes('/node_modules/react-dom/') ||
              path.includes('/node_modules/react-router') ||
              path.includes('/node_modules/scheduler/')
            ) {
              return 'vendor-react'
            }
            if (
              path.includes('/node_modules/antd/') ||
              path.includes('/node_modules/@ant-design/') ||
              path.includes('/node_modules/@rc-component/') ||
              path.includes('/node_modules/rc-')
            ) {
              return 'vendor-antd'
            }
            if (path.includes('/node_modules/@tanstack/')) return 'vendor-tanstack'
            if (path.includes('/node_modules/artplayer/')) return 'vendor-player'
            if (path.includes('/node_modules/yet-another-react-lightbox/')) {
              return 'vendor-lightbox'
            }
            if (path.includes('/node_modules/lucide-react/')) return 'vendor-icons'
            // 预览专用的大库单独分包，只有打开对应文件时才加载。
            if (path.includes('/node_modules/pdfjs-dist/')) return 'vendor-pdfjs'
            if (path.includes('/node_modules/highlight.js/')) return 'vendor-highlight'
            if (path.includes('/node_modules/mammoth/')) return 'vendor-docx'
            if (
              path.includes('/node_modules/read-excel-file/') ||
              path.includes('/node_modules/worker-f/')
            ) {
              return 'vendor-xlsx'
            }
            return 'vendor'
          },
        },
      },
    },
  }
})
