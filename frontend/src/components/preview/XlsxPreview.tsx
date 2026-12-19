import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, Spin } from 'antd'
import readXlsxFile from 'read-excel-file/browser'
import type { CellValue, Sheet, SheetData } from 'read-excel-file/browser'
import type { Entry } from '../../api/types'
import { fetchPreviewBytes } from '../../cache/fileCache'
import './documentPreview.css'

const MAX_XLSX_BYTES = 30 * 1024 * 1024
const MAX_ROWS = 1000
const MAX_COLUMNS = 60

/** 0 -> A, 25 -> Z, 26 -> AA，与 Excel 列名一致。 */
function columnLabel(index: number): string {
  let label = ''
  let value = index
  while (value >= 0) {
    label = String.fromCharCode(65 + (value % 26)) + label
    value = Math.floor(value / 26) - 1
  }
  return label
}

function formatCell(value: CellValue | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) {
    const pad = (part: number) => String(part).padStart(2, '0')
    const date = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
    const hasTime = value.getHours() || value.getMinutes() || value.getSeconds()
    return hasTime ? `${date} ${pad(value.getHours())}:${pad(value.getMinutes())}` : date
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return String(value)
}

function clampSheet(data: SheetData): {
  rows: SheetData
  columns: number
  truncated: boolean
} {
  const maxColumns = data.reduce((max, row) => Math.max(max, row.length), 0)
  return {
    rows: data.slice(0, MAX_ROWS),
    columns: Math.min(maxColumns, MAX_COLUMNS),
    truncated: data.length > MAX_ROWS || maxColumns > MAX_COLUMNS,
  }
}

export interface XlsxViewerProps {
  sourceKey: string
  loadBytes: () => Promise<ArrayBuffer>
}

export function XlsxViewer({ sourceKey, loadBytes }: XlsxViewerProps) {
  const { t } = useTranslation()
  const [active, setActive] = useState(0)
  const loadRef = useRef(loadBytes)
  loadRef.current = loadBytes

  const query = useQuery({
    queryKey: ['preview-xlsx', sourceKey],
    queryFn: async () => {
      const buffer = await loadRef.current()
      return (await readXlsxFile(buffer, { worker: false })) as Sheet[]
    },
    retry: false,
    staleTime: 60_000,
  })

  useEffect(() => {
    setActive(0)
  }, [sourceKey])

  const sheets = query.data ?? []
  const sheet = sheets[Math.min(active, Math.max(0, sheets.length - 1))]
  const table = useMemo(() => clampSheet(sheet?.data ?? []), [sheet])

  if (query.isLoading) {
    return (
      <div className="dragon-doc-loading">
        <Spin size="large" />
      </div>
    )
  }

  if (query.isError) {
    return (
      <div className="dragon-doc-loading">
        <Alert
          type="error"
          showIcon
          message={t('Excel 预览失败')}
          description={query.error instanceof Error ? query.error.message : String(query.error)}
        />
      </div>
    )
  }

  if (!sheet) {
    return <div className="dragon-preview-empty">{t('工作簿里没有可显示的工作表')}</div>
  }

  return (
    <div className="dragon-xlsx-wrap">
      {sheets.length > 1 && (
        <div className="dragon-sheet-tabs" role="tablist">
          {sheets.map((item, index) => (
            <button
              key={`${item.sheet}-${index}`}
              type="button"
              role="tab"
              aria-selected={index === active}
              className={index === active ? 'active' : ''}
              onClick={() => setActive(index)}
            >
              {item.sheet || t('工作表 {{index}}', { index: index + 1 })}
            </button>
          ))}
        </div>
      )}
      {table.truncated && (
        <div className="dragon-preview-hint">
          {t('表格较大，仅显示前 {{rows}} 行、{{columns}} 列', {
            rows: MAX_ROWS,
            columns: MAX_COLUMNS,
          })}
        </div>
      )}
      <div className="dragon-xlsx-scroll">
        <table className="dragon-csv-table dragon-xlsx-table">
          <thead>
            <tr>
              <th className="dragon-row-num">#</th>
              {Array.from({ length: table.columns }, (_, index) => (
                <th key={index}>{columnLabel(index)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td className="dragon-row-num">{rowIndex + 1}</td>
                {Array.from({ length: table.columns }, (_, columnIndex) => (
                  <td key={columnIndex}>{formatCell(row[columnIndex])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {table.rows.length === 0 && <div className="dragon-preview-empty">{t('空工作表')}</div>}
      </div>
    </div>
  )
}

export function XlsxPreview({ entry }: { entry: Entry }) {
  return (
    <XlsxViewer
      sourceKey={`${entry.path}|${entry.modified}|${entry.size}`}
      loadBytes={() => fetchPreviewBytes(entry, 'xlsx', MAX_XLSX_BYTES)}
    />
  )
}
