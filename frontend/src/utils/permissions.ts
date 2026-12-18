import { isDesktopLocalDevice, isDevicePath } from '../api/device'
import type { Entry } from '../api/types'

export type FsAction = 'upload' | 'delete' | 'download' | 'share'

export function can(action: FsAction, entry: Entry): boolean {
  if (entry.readonly && action !== 'download') return false
  const capability = action === 'share' ? 'shared' : action
  return entry.limits.includes(capability)
}

/**
 * 是否允许在线编辑该文件。
 * 云盘文件按 upload 能力位判断；桌面端本机文件没有 upload 能力位，
 * 非只读/非受限即可编辑。
 */
export function canEditText(entry: Entry): boolean {
  if (can('upload', entry)) return true
  return isDesktopLocalDevice() && isDevicePath(entry.path) && !entry.readonly
}
