import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// 生成客户端界面版本号：构建时间 + index.html 摘要。
// index.html 引用了所有带哈希的资源，摘要变化即可代表一次前端更新。
const dist = resolve(process.cwd(), 'dist')
const builtAt = Date.now()
const index = readFileSync(resolve(dist, 'index.html'))
const hash = createHash('sha1').update(index).digest('hex').slice(0, 8)
const version = `${builtAt}-${hash}`
writeFileSync(
  resolve(dist, 'version.json'),
  `${JSON.stringify({ version, builtAt })}\n`,
  'utf8',
)
console.log(`客户端界面版本: ${version}`)
