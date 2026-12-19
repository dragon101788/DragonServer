import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pruneReleaseDir } from '../../scripts/release-layout.mjs'
import { ensureReleaseNotes } from '../../scripts/release-notes.mjs'
import { notifyClientRelease } from '../../scripts/release-notify.mjs'

// 打包客户端后由 打包客户端.bat 调用：
// 为 release/DragonClient-<version>-win-x64.zip 写入 client-release.json 元数据。
const scriptDir = dirname(fileURLToPath(import.meta.url))
const clientDir = resolve(scriptDir, '..')
const rootDir = resolve(clientDir, '..')
const releaseDir = process.argv[2] ? resolve(process.argv[2]) : join(rootDir, 'release')

const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'))
const version = String(pkg.version || '').trim()
if (!version) {
  console.error('package.json 缺少 version')
  process.exit(1)
}
const fileName = `DragonClient-${version}-win-x64.zip`
const zipPath = join(releaseDir, fileName)
if (!existsSync(zipPath)) {
  console.error(`未找到发布包: ${zipPath}`)
  process.exit(1)
}

mkdirSync(releaseDir, { recursive: true })
const metaPath = join(releaseDir, 'client-release.json')
let meta = {}
try {
  const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
  if (parsed && typeof parsed === 'object') meta = parsed
} catch {
  /* 文件不存在或格式不正确时重新生成 */
}

const data = readFileSync(zipPath)
const stat = statSync(zipPath)
const previousDesktop = meta.desktop
const previousDesktopBuiltAt =
  previousDesktop && previousDesktop.file !== fileName
    ? Number(previousDesktop.builtAt) || 0
    : 0
const notes = ensureReleaseNotes({
  root: rootDir,
  platform: 'desktop',
  version,
  previousBuiltAt: previousDesktopBuiltAt,
  fallback: '桌面客户端常规更新与问题修复',
})
meta.desktop = {
  version,
  file: fileName,
  size: data.length,
  sha256: createHash('sha256').update(data).digest('hex'),
  builtAt: Date.now(),
  notes,
}
writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
console.log(`桌面端发布元数据已写入: ${metaPath} (版本 ${version}, ${stat.size} 字节)`)
console.log(`更新说明: ${notes.length} 条`)

// release/ 只保留最新版本，旧安装包归档到 release/history/。
pruneReleaseDir(releaseDir)

// 向所有客户端推送大更新通知，由用户决定是否立即更新。
await notifyClientRelease({
  root: rootDir,
  kind: 'desktop',
  version,
  notes,
  builtAt: meta.desktop.builtAt,
})
