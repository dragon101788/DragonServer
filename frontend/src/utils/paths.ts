import { basename, dirname, getEntry, joinPath, normalizePath } from '../api/webdav'

/** 判断 path 是否等于 parent 或位于 parent 目录内部。 */
export function isSameOrInside(path: string, parent: string): boolean {
  const child = normalizePath(path)
  const base = normalizePath(parent)
  if (base === '/') return child !== '/'
  return child === base || child.startsWith(`${base}/`)
}

/**
 * 目标已存在时返回第一个可用的 "name (n).ext" 路径。
 * 目录使用完整名称做后缀，避免把名称里的点误当成扩展名。
 */
export async function uniquePath(target: string, directory = false): Promise<string> {
  const existing = await getEntry(target).catch(() => null)
  if (!existing) return target

  const parent = dirname(target)
  const name = basename(target)
  const dot = directory ? -1 : name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''

  for (let index = 1; index < 1000; index += 1) {
    const candidate = joinPath(parent, `${stem} (${index})${extension}`)
    const hit = await getEntry(candidate).catch(() => null)
    if (!hit) return candidate
  }

  throw new Error('同名文件过多，无法自动重命名')
}
