import type { ReactNode } from 'react'
import { Bell, Images, LayoutGrid, List, MessageCircle } from 'lucide-react'
import type { ViewMode } from '../../stores/files'

export const VIEW_META: Record<ViewMode, { label: string; icon: ReactNode }> = {
  list: { label: '列表', icon: <List size={16} /> },
  grid: { label: '网格', icon: <LayoutGrid size={16} /> },
  photos: { label: '照片墙', icon: <Images size={16} /> },
  chat: { label: 'AI 对话', icon: <MessageCircle size={16} /> },
  inbox: { label: '消息', icon: <Bell size={16} /> },
}

/** 文件浏览器的三种布局；AI 对话与消息中心是独立模块，不属于文件视图。 */
export const FILE_VIEW_ORDER: ViewMode[] = ['list', 'grid', 'photos']

export const VIEW_ORDER: ViewMode[] = [...FILE_VIEW_ORDER, 'chat', 'inbox']

export function isFileView(mode: ViewMode): mode is 'list' | 'grid' | 'photos' {
  return mode === 'list' || mode === 'grid' || mode === 'photos'
}

/** AI 对话 / 消息中心这类非文件模块视图。 */
export function isModuleView(mode: ViewMode): boolean {
  return mode === 'chat' || mode === 'inbox'
}
