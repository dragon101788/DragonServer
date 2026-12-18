import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// 快速打包脚本：只把 package.json 的 build.files 列出的文件打成 app.asar，
// 不重新下载/复制 Electron 运行时、不生成发布 zip，用于本机安装目录快速更新。
// 用法：
//   node scripts/pack-asar.mjs                      # 只生成 dist/app.asar
//   node scripts/pack-asar.mjs --sync               # 生成并覆盖 ../DragonClient/resources/app.asar
//   node scripts/pack-asar.mjs --out <path>         # 输出到指定文件
const require = createRequire(import.meta.url)
const asar = require('@electron/asar')

const scriptDir = dirname(fileURLToPath(import.meta.url))
const clientDir = resolve(scriptDir, '..')
const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'))
const entries = Array.isArray(pkg.build?.files) ? pkg.build.files : []

if (!entries.length) {
  console.error('package.json 缺少 build.files')
  process.exit(1)
}

const files = ['package.json']
function collect(relPath) {
  if (relPath === 'package.json') return
  const abs = join(clientDir, relPath)
  if (!existsSync(abs)) return
  const info = statSync(abs)
  if (info.isDirectory()) {
    for (const child of readdirSync(abs)) {
      if (child === 'node_modules' || child === '.DS_Store') continue
      collect(join(relPath, child))
    }
    return
  }
  if (info.isFile()) files.push(relative(clientDir, abs).split('\\').join('/'))
}
// 生产依赖（如 adm-zip）需要一并打进 asar，与 electron-builder 的产物保持一致。
for (const dep of Object.keys(pkg.dependencies || {})) {
  collect(join('node_modules', dep))
}
for (const entry of entries) {
  if (entry.includes('*')) {
    // 支持 "ui/**/*" / "assets/**/*" 这类简单通配
    const root = entry.split('/**')[0].split('/*')[0]
    if (root) collect(root)
  } else {
    collect(entry)
  }
}

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outPath =
  outIndex >= 0 && args[outIndex + 1]
    ? resolve(args[outIndex + 1])
    : join(clientDir, 'dist', 'app.asar')
const shouldSync = args.includes('--sync')

const started = Date.now()
await asar.createPackageFromFiles(clientDir, outPath, files)
const sizeMb = (statSync(outPath).size / 1024 / 1024).toFixed(2)
console.log(`已生成 ${outPath}（${files.length} 个文件，${sizeMb} MB，耗时 ${Date.now() - started}ms）`)

if (shouldSync) {
  const target = resolve(clientDir, '..', 'DragonClient', 'resources', 'app.asar')
  if (!existsSync(dirname(target))) {
    console.error(`未找到已安装客户端目录: ${dirname(target)}`)
    process.exit(1)
  }
  const { copyFileSync } = await import('node:fs')
  copyFileSync(outPath, target)
  console.log(`已覆盖 ${target}`)
}
