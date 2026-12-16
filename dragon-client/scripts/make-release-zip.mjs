import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// 将 dist/win-unpacked 打包为发布 zip，压缩包内顶层目录固定为 DragonClient/，
// 便于用户直接解压覆盖原安装目录；zip 文件名仍为 DragonClient-<version>-win-x64.zip。
const scriptDir = dirname(fileURLToPath(import.meta.url))
const clientDir = resolve(scriptDir, '..')
const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'))
const version = String(pkg.version || '').trim()
if (!version) {
  console.error('package.json 缺少 version')
  process.exit(1)
}

const distDir = join(clientDir, 'dist')
const unpacked = join(distDir, 'win-unpacked')
if (!existsSync(join(unpacked, 'DragonClient.exe'))) {
  console.error(`未找到构建产物: ${join(unpacked, 'DragonClient.exe')}`)
  process.exit(1)
}

const stageRoot = join(distDir, '.zip-stage')
const stageClient = join(stageRoot, 'DragonClient')
rmSync(stageRoot, { recursive: true, force: true })
mkdirSync(stageClient, { recursive: true })
cpSync(unpacked, stageClient, { recursive: true })

const zipName = `DragonClient-${version}-win-x64.zip`
const zipPath = join(distDir, zipName)
rmSync(zipPath, { force: true })

const tarExe =
  process.env.TAR_EXE ||
  (process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar')
const result = spawnSync(tarExe, ['-a', '-cf', zipPath, '-C', stageRoot, 'DragonClient'], {
  stdio: 'inherit',
})
rmSync(stageRoot, { recursive: true, force: true })
if (result.status !== 0) {
  console.error(`打包 zip 失败（退出码 ${result.status}）`)
  process.exit(result.status || 1)
}
console.log(`发布包已生成: ${zipPath} (内含 DragonClient/ 目录)`)
