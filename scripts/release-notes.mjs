import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// 发布说明（Release Notes）维护：
// - CHANGELOG.md 按「平台 + 版本」记录每次发布的更新要点；
// - 打包脚本发布时调用 ensureReleaseNotes：优先取 CHANGELOG 已有条目 / DRAGON_RELEASE_NOTES，
//   否则自动从上次发布以来的 git 提交生成，并自动写入 CHANGELOG.md；
// - 返回的条目写入 release/client-release.json，供 /client_release/latest.json 下发给客户端展示。

export const PLATFORM_LABELS = {
  desktop: '桌面客户端',
  android: 'Android 客户端',
  ui: '前端界面',
}

const PLATFORM_PATHS = {
  desktop: ['dragon-client', 'frontend/src'],
  android: ['frontend/src', 'frontend/android'],
  ui: ['frontend/src'],
}

const CHANGELOG_HEADER = `# 更新日志

> 本文件由发布脚本自动维护：每次发布桌面客户端、Android 客户端或前端界面热更新时，会把对应版本的更新要点写入这里，并同步到 release/client-release.json 供「检查更新」展示。

`

function stripBullet(line) {
  return String(line || '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '')
    .trim()
}

export function normalizeNotes(value) {
  if (Array.isArray(value)) {
    return value.map(stripBullet).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n/)
      .map(stripBullet)
      .filter(Boolean)
  }
  return []
}

export function formatLocalDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function changelogPath(root) {
  return join(resolve(root), 'CHANGELOG.md')
}

/** 解析 CHANGELOG.md 为条目数组：{ platform, version, date, notes }。 */
export function parseChangelog(text) {
  const entries = []
  const labelToPlatform = Object.fromEntries(
    Object.entries(PLATFORM_LABELS).map(([platform, label]) => [label, platform]),
  )
  let current = null
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      current = null
      const rest = heading[1]
      for (const [label, platform] of Object.entries(labelToPlatform)) {
        if (!rest.startsWith(`${label} `)) continue
        const tail = rest.slice(label.length + 1).trim()
        const [versionPart, datePart] = tail.split(/\s*·\s*/)
        const version = (versionPart || '').trim()
        if (!version) break
        current = {
          platform,
          version,
          date: (datePart || '').trim(),
          notes: [],
        }
        entries.push(current)
        break
      }
      continue
    }
    if (!current) continue
    const bullet = /^\s*[-*+]\s+(.*\S)\s*$/.exec(line)
    if (bullet) {
      current.notes.push(bullet[1].trim())
    }
  }
  return entries
}

/** 读取 CHANGELOG.md 中指定平台 + 版本的更新要点。 */
export function readReleaseNotes(root, platform, version) {
  const file = changelogPath(root)
  if (!existsSync(file)) return []
  try {
    const entries = parseChangelog(readFileSync(file, 'utf8'))
    const found = entries.find(
      (entry) => entry.platform === platform && entry.version === String(version),
    )
    return found ? found.notes : []
  } catch {
    return []
  }
}

/** 将一条发布记录写入 CHANGELOG.md（已存在同平台同版本时保留原记录）。 */
export function recordReleaseNotes({ root, platform, version, notes, date } = {}) {
  const label = PLATFORM_LABELS[platform]
  if (!label) throw new Error(`未知发布平台: ${platform}`)
  const cleanNotes = normalizeNotes(notes)
  if (!cleanNotes.length) return { notes: [], created: false, path: changelogPath(root) }

  const file = changelogPath(root)
  const existingText = existsSync(file) ? readFileSync(file, 'utf8') : CHANGELOG_HEADER
  const text = existingText.includes('# 更新日志') ? existingText : `${CHANGELOG_HEADER}${existingText}`
  const entries = parseChangelog(text)
  const existing = entries.find(
    (entry) => entry.platform === platform && entry.version === String(version),
  )
  if (existing && existing.notes.length) {
    return { notes: existing.notes, created: false, path: file }
  }

  const section = `## ${label} ${version} · ${date || formatLocalDate()}\n\n${cleanNotes
    .map((note) => `- ${note}`)
    .join('\n')}\n\n`

  let nextText
  const marker = '\n## '
  const hasSections = text.includes(marker)
  if (existing) {
    // 已有同名空条目：移除后按新内容重新插入顶部。
    const withoutEmpty = text.replace(
      new RegExp(`## ${label} ${String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*\\n(?:[^#\\n].*\\n?|\\n)*`),
      '',
    )
    nextText = insertSection(withoutEmpty, section)
  } else {
    nextText = insertSection(text, section)
  }
  writeFileSync(file, nextText.replace(/\n{3,}/g, '\n\n'), 'utf8')
  void hasSections
  return { notes: cleanNotes, created: true, path: file }
}

function insertSection(text, section) {
  const markerIndex = text.indexOf('\n## ')
  if (markerIndex >= 0) {
    return `${text.slice(0, markerIndex + 1)}${section}${text.slice(markerIndex + 1)}`
  }
  const trimmed = text.trimEnd()
  return `${trimmed}\n\n${section}`
}

/** 从 git 提交记录提取更新要点（自 lastBuiltAt 之后，按平台相关目录过滤）。 */
export function collectGitNotes(root, platform, sinceMs, max = 10) {
  const repo = resolve(root)
  const paths = PLATFORM_PATHS[platform] || []
  const readLog = (withPaths) => {
    const args = ['log', '--pretty=format:%s', '-n', '80']
    if (sinceMs && Number.isFinite(sinceMs) && sinceMs > 0) {
      args.push(`--since=@${Math.floor(sinceMs / 1000)}`)
    }
    args.push('--')
    if (withPaths && paths.length) args.push(...paths)
    else args.push('.')
    try {
      return execFileSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      return ''
    }
  }
  const clean = (output) =>
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !/^Merge\b/i.test(line) &&
          !/^chore\(release\)/i.test(line),
      )
  let lines = clean(readLog(true))
  if (!lines.length) lines = clean(readLog(false))
  // 同一说明只保留一次
  lines = [...new Set(lines)]
  if (lines.length > max) {
    return [...lines.slice(0, max), `另有 ${lines.length - max} 条提交更新`]
  }
  return lines
}

/**
 * 发布时获取并记录更新说明：
 * 1. CHANGELOG.md 已有该平台 + 版本的条目 -> 直接使用；
 * 2. 环境变量 DRAGON_RELEASE_NOTES（多行 / 换行分隔）-> 写入 CHANGELOG.md；
 * 3. 自动从上次发布时间之后的 git 提交生成 -> 写入 CHANGELOG.md。
 */
export function ensureReleaseNotes({
  root,
  platform,
  version,
  previousBuiltAt,
  notes,
  date,
  max = 10,
  fallback = '常规更新与问题修复',
} = {}) {
  const existing = readReleaseNotes(root, platform, version)
  if (existing.length) return existing

  let cleanNotes = normalizeNotes(notes)
  if (!cleanNotes.length) {
    cleanNotes = normalizeNotes(process.env.DRAGON_RELEASE_NOTES || '')
  }
  if (!cleanNotes.length) {
    cleanNotes = collectGitNotes(root, platform, previousBuiltAt, max)
  }
  if (!cleanNotes.length) cleanNotes = [fallback]
  return recordReleaseNotes({
    root,
    platform,
    version,
    notes: cleanNotes,
    date: date || formatLocalDate(),
  }).notes
}
