import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const dist = resolve(process.cwd(), 'dist')
if (!existsSync(dist)) {
  console.error('dist 不存在，请先运行 npm run build')
  process.exit(1)
}

const target = resolve(process.cwd(), '..', 'src', 'webapp')
rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })
cpSync(dist, target, { recursive: true })

// 独立用户管理入口：/userManager/
const userManagerSource = resolve(dist, 'userManager.html')
if (existsSync(userManagerSource)) {
  const userManagerTarget = resolve(target, 'userManager')
  mkdirSync(userManagerTarget, { recursive: true })
  cpSync(userManagerSource, resolve(userManagerTarget, 'index.html'))
}
console.log(`已复制 dist -> ${target}`)
