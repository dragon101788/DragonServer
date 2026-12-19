import { cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { ensureReleaseNotes, formatLocalDate } from '../../scripts/release-notes.mjs'
import { notifyClientRelease } from '../../scripts/release-notify.mjs'

// 发布可热更新的客户端界面包：
//   1. 以 base=/ 构建（供 WebView 的 https://localhost 使用）
//   2. 打包 dist 为 zip，写入 src/client_ui/
//   3. 生成 version.json，App 启动时据此判断是否需要更新
const scriptDir = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(scriptDir, '..')
const rootDir = resolve(frontendDir, '..')
const dist = join(frontendDir, 'dist')
const target = join(rootDir, 'src', 'client_ui')
const isWindows = process.platform === 'win32'

const build = spawnSync(isWindows ? 'npm.cmd' : 'npm', ['run', 'build:app'], {
  cwd: frontendDir,
  stdio: 'inherit',
  shell: isWindows,
})
if (build.status !== 0) {
  process.exit(build.status ?? 1)
}

const version = JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8'))
let previousUiBuiltAt = 0
try {
  const previous = JSON.parse(readFileSync(join(target, 'version.json'), 'utf8'))
  previousUiBuiltAt = Number(previous?.builtAt) || 0
} catch {
  /* 首次发布 */
}
const uiNotes = ensureReleaseNotes({
  root: rootDir,
  platform: 'ui',
  version: formatLocalDate(),
  previousBuiltAt: previousUiBuiltAt,
  fallback: '界面常规更新与问题修复',
})
version.notes = uiNotes
mkdirSync(target, { recursive: true })
const zipPath = join(target, `${version.version}.zip`)
rmSync(zipPath, { force: true })

if (isWindows) {
  const result = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${dist}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    { stdio: 'inherit' },
  )
  if (result.status !== 0) {
    console.error('打包客户端界面 zip 失败')
    process.exit(result.status ?? 1)
  }
} else {
  const result = spawnSync('zip', ['-rq', zipPath, '.'], { cwd: dist, stdio: 'inherit' })
  if (result.status !== 0) {
    console.error('打包客户端界面 zip 失败（需要 zip 命令）')
    process.exit(result.status ?? 1)
  }
}

writeFileSync(join(target, 'version.json'), `${JSON.stringify(version)}\n`, 'utf8')

// 同步一份到 DragonClient，作为桌面客户端的内置基线。
const desktopUi = join(rootDir, 'dragon-client', 'ui')
rmSync(desktopUi, { recursive: true, force: true })
mkdirSync(desktopUi, { recursive: true })
cpSync(dist, desktopUi, { recursive: true })

// 只保留最近两个版本，避免目录膨胀
const zips = readdirSync(target)
  .filter((name) => name.endsWith('.zip'))
  .map((name) => ({ name, mtime: statSync(join(target, name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime)
for (const old of zips.slice(2)) {
  rmSync(join(target, old.name), { force: true })
}

console.log(`客户端界面已发布: ${version.version}`)
console.log(`更新说明已写入 CHANGELOG.md: ${uiNotes.length} 条`)

// 向所有在线客户端推送热更新通知：客户端收到后自动热更新。
await notifyClientRelease({
  root: rootDir,
  kind: 'ui',
  version: version.version,
  notes: uiNotes,
  builtAt: version.builtAt,
})
