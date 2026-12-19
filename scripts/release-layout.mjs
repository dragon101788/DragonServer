import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// 发布目录规范：release/ 根目录只保留每个平台最新版本的安装包和 client-release.json，
// 旧版本统一移到 release/history/。桌面端与 Android 打包脚本发布后都会调用这里。

const PLATFORM_PATTERNS = [
  { platform: 'android', pattern: /^DragonFiles-(\d+(?:\.\d+)*)-debug\.apk$/ },
  { platform: 'desktop', pattern: /^DragonClient-(\d+(?:\.\d+)*)-win-x64\.zip$/ },
]

function versionKey(version) {
  return version.split('.').map((part) => Number.parseInt(part, 10) || 0)
}

function compareVersion(a, b) {
  const left = versionKey(a)
  const right = versionKey(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 归档 releaseDir 根目录中过期的安装包到 releaseDir/history/。
 * 每个平台只保留版本号最高的一个，其余文件移动进 history/（同名旧文件会被覆盖）。
 * @param {string} releaseDir
 * @returns {{ kept: string[], moved: string[] }}
 */
export function pruneReleaseDir(releaseDir) {
  const root = resolve(releaseDir)
  const result = { kept: [], moved: [] }
  if (!existsSync(root)) return result

  const names = readdirSync(root).filter((name) => {
    try {
      return statSync(join(root, name)).isFile()
    } catch {
      return false
    }
  })

  let historyDir = ''
  const ensureHistory = () => {
    if (!historyDir) {
      historyDir = join(root, 'history')
      mkdirSync(historyDir, { recursive: true })
    }
    return historyDir
  }

  for (const { pattern } of PLATFORM_PATTERNS) {
    let bestName = ''
    let bestVersion = ''
    for (const name of names) {
      const match = pattern.exec(name)
      if (!match) continue
      const version = match[1]
      if (!bestVersion || compareVersion(version, bestVersion) > 0) {
        bestVersion = version
        bestName = name
      }
    }
    for (const name of names) {
      const match = pattern.exec(name)
      if (!match) continue
      if (name === bestName) {
        if (!result.kept.includes(name)) result.kept.push(name)
        continue
      }
      const dest = join(ensureHistory(), name)
      try {
        if (existsSync(dest)) rmSync(dest, { force: true })
        renameSync(join(root, name), dest)
        result.moved.push(name)
        console.log(`[release] 归档旧版本: ${name} -> history/`)
      } catch (error) {
        console.warn(`[release] 归档 ${name} 失败: ${error instanceof Error ? error.message : error}`)
      }
    }
  }
  return result
}
