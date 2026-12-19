import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Alert, Spin } from 'antd'
import DOMPurify from 'dompurify'
import mammoth from 'mammoth/mammoth.browser.min.js'
import type { Entry } from '../../api/types'
import { fetchPreviewBytes } from '../../cache/fileCache'
import './documentPreview.css'

const MAX_DOCX_BYTES = 40 * 1024 * 1024

export interface DocxViewerProps {
  sourceKey: string
  loadBytes: () => Promise<ArrayBuffer>
}

export function DocxViewer({ sourceKey, loadBytes }: DocxViewerProps) {
  const { t } = useTranslation()
  const loadRef = useRef(loadBytes)
  loadRef.current = loadBytes
  const query = useQuery({
    queryKey: ['preview-docx', sourceKey],
    queryFn: async () => {
      const buffer = await loadRef.current()
      const result = await mammoth.convertToHtml({ arrayBuffer: buffer })
      return {
        html: DOMPurify.sanitize(result.value),
        warnings: result.messages.length,
      }
    },
    retry: false,
    staleTime: 60_000,
  })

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
          message={t('Word 文档预览失败')}
          description={query.error instanceof Error ? query.error.message : String(query.error)}
        />
      </div>
    )
  }

  return (
    <div className="dragon-markdown-scroll">
      <div className="dragon-docx">
        {query.data?.warnings ? (
          <div className="dragon-preview-hint">
            {t('文档包含 {{count}} 处无法完全还原的格式，已尽量显示', { count: query.data.warnings })}
          </div>
        ) : null}
        <div
          className="dragon-markdown dragon-docx-paper"
          dangerouslySetInnerHTML={{ __html: query.data?.html ?? '' }}
        />
      </div>
    </div>
  )
}

export function DocxPreview({ entry }: { entry: Entry }) {
  return (
    <DocxViewer
      sourceKey={`${entry.path}|${entry.modified}|${entry.size}`}
      loadBytes={() => fetchPreviewBytes(entry, 'docx', MAX_DOCX_BYTES)}
    />
  )
}
