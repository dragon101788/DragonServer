import type { Entry } from '../api/types'

export type FsAction = 'upload' | 'delete' | 'download' | 'share'

export function can(action: FsAction, entry: Entry): boolean {
  if (entry.readonly && action !== 'download') return false
  const capability = action === 'share' ? 'shared' : action
  return entry.limits.includes(capability)
}
