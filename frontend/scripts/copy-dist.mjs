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
console.log(`已复制 dist -> ${target}`)
