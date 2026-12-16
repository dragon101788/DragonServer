import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  base: '/share-assets/',
  root: resolve(process.cwd(), 'share'),
  publicDir: resolve(process.cwd(), 'public'),
  plugins: [react()],
  build: {
    outDir: resolve(process.cwd(), '../src/shareweb'),
    emptyOutDir: true,
    sourcemap: false,
  },
})
