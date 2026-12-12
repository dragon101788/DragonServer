import type { ReactNode } from 'react'
import { Images, LayoutGrid, List, MessageCircle } from 'lucide-react'
import type { ViewMode } from '../../stores/files'

export const VIEW_META: Record<ViewMode, { label: string; icon: ReactNode }> = {
  list: { label: '列表', icon: <List size={16} /> },
  grid: { label: '网格', icon: <LayoutGrid size={16} /> },
  photos: { label: '照片墙', icon: <Images size={16} /> },
  chat: { label: 'AI 对话', icon: <MessageCircle size={16} /> },
}

export const VIEW_ORDER: ViewMode[] = ['list', 'grid', 'photos', 'chat']
