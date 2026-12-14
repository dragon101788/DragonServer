import { useState } from 'react'
import { Button, Dropdown } from 'antd'
import { useTranslation } from 'react-i18next'
import { MoreHorizontal } from 'lucide-react'
import type { Entry } from '../../api/types'
import { extensionOf, isDesktopOpenWithAvailable, useOpenWithApps } from '../../utils/openWith'
import { buildFileMenu, type FileMenuHandlers } from './fileMenu'
import { buildSelectionMenu, type SelectionMenuHandlers } from './selectionMenu'

interface FileActionsProps extends FileMenuHandlers {
  entry: Entry
  className?: string
  /** 网格多选时，若该卡片在选区内则弹出批量菜单。 */
  selection?: {
    entries: Entry[]
    handlers: SelectionMenuHandlers
  }
}

export function FileActions({ entry, className, selection, ...handlers }: FileActionsProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const batch =
    selection
    && selection.entries.length > 1
    && selection.entries.some((item) => item.path === entry.path)
      ? selection
      : null
  const openWith = useOpenWithApps(
    extensionOf(entry.name),
    open && !batch && isDesktopOpenWithAvailable(),
  )
  const { items, onClick } = batch
    ? buildSelectionMenu(batch.entries, batch.handlers)
    : buildFileMenu(entry, handlers, { openWith })

  if (!items.length) return null

  return (
    <Dropdown trigger={['click']} menu={{ items, onClick }} onOpenChange={setOpen}>
      <Button
        type="text"
        size="small"
        className={className}
        icon={<MoreHorizontal size={16} />}
        aria-label={t('更多操作')}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      />
    </Dropdown>
  )
}
