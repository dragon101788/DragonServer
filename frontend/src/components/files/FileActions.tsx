import { Button, Dropdown } from 'antd'
import { MoreHorizontal } from 'lucide-react'
import type { Entry } from '../../api/types'
import { buildFileMenu, type FileMenuHandlers } from './fileMenu'

interface FileActionsProps extends FileMenuHandlers {
  entry: Entry
  className?: string
}

export function FileActions({ entry, className, ...handlers }: FileActionsProps) {
  const { items, onClick } = buildFileMenu(entry, handlers)

  if (!items.length) return null

  return (
    <Dropdown trigger={['click']} menu={{ items, onClick }}>
      <Button
        type="text"
        size="small"
        className={className}
        icon={<MoreHorizontal size={16} />}
        aria-label="更多操作"
        onClick={(event) => event.stopPropagation()}
      />
    </Dropdown>
  )
}
