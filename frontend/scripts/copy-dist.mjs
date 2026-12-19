import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const dist = resolve(process.cwd(), 'dist')
if (!existsSync(dist)) {
  console.error('dist 不存在，请先运行 npm run build')
  process.exit(1)
}

// 防止把客户端热更新的 base=/ 构建误复制到 Web 版（会导致 /assets 被 WebDAV 拦截 401）。
const indexHtml = readFileSync(resolve(dist, 'index.html'), 'utf8')
if (/(?:src|href)=["']\/assets\//.test(indexHtml)) {
  console.error(
    'dist 是 base=/ 的客户端热更新构建，不能复制到 src/webapp；请先执行 npm run build（或直接 npm run publish:all）。',
  )
  process.exit(1)
}

const target = resolve(process.cwd(), '..', 'src', 'webapp')
rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })
cpSync(dist, target, { recursive: true })
console.log(`已复制 dist -> ${target}`)
