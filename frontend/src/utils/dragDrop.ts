import type { Entry } from '../api/types'

/** 站内拖拽的 DataTransfer 类型；目录树等放置区靠它区分外部文件。 */
export const DRAG_ENTRIES_MIME = 'application/x-dragon-entries'

export interface DragEntryPayload {
  path: string
  name: string
  type: Entry['type']
  size?: number
}

/** 拖拽数据只带必要字段，拖到页面外也不会泄露完整 Entry。 */
export function serializeDragEntries(items: Entry[]): string {
  return JSON.stringify(
    items.map((item) => ({
      path: item.path,
      name: item.name,
      type: item.type,
      size: item.size,
    })),
  )
}

export function parseDragEntries(raw: string): DragEntryPayload[] {
  try {
    const data = JSON.parse(raw) as unknown
    if (!Array.isArray(data)) return []
    return data.filter(
      (item): item is DragEntryPayload =>
        Boolean(item)
        && typeof (item as DragEntryPayload).path === 'string'
        && typeof (item as DragEntryPayload).name === 'string'
        && ((item as DragEntryPayload).type === 'file'
          || (item as DragEntryPayload).type === 'directory'),
    )
  } catch {
    return []
  }
}

function fallbackEntry(item: DragEntryPayload): Entry {
  return {
    path: item.path,
    name: item.name,
    type: item.type,
    readonly: false,
    contentType: '',
    size: Number(item.size) || 0,
    created: '',
    modified: '',
    limits: [],
  }
}

/**
 * 把 dataTransfer 里的最小条目映射回当前列表的完整 Entry。
 * 找不到时返回 limits 为空的占位 Entry：后续权限判断会安全地拒绝，
 * 而不是因为 limits 为 undefined 抛异常。
 */
export function resolveDragEntries(raw: string, source: Entry[]): Entry[] {
  return parseDragEntries(raw).map(
    (item) => source.find((entry) => entry.path === item.path) ?? fallbackEntry(item),
  )
}

// 拖拽期间共享当前拖动的完整条目，供目录树在 dragover 阶段校验目标。
let currentDragEntries: Entry[] | null = null

export function setCurrentDragEntries(items: Entry[] | null): void {
  currentDragEntries = items && items.length ? items : null
}

export function getCurrentDragEntries(): Entry[] | null {
  return currentDragEntries
}
