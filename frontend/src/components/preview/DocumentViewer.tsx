import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, Button, Empty, Spin } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { Download, FileArchive, SquarePen, X } from 'lucide-react'
import type { Entry } from '../../api/types'
import { dirname, webdavUrl } from '../../api/webdav'
import { downloadEntry, fetchPreviewText } from '../../cache/fileCache'
import { canEditText } from '../../utils/permissions'
import { isTextEditable, previewKind, type PreviewKind } from '../../utils/preview'

const PdfPreview = lazy(() =>
  import('./PdfPreview').then((module) => ({ default: module.PdfPreview })),
)
const TextPreview = lazy(() =>
  import('./TextPreview').then((module) => ({ default: module.TextPreview })),
)
const DocxPreview = lazy(() =>
  import('./DocxPreview').then((module) => ({ default: module.DocxPreview })),
)
const XlsxPreview = lazy(() =>
  import('./XlsxPreview').then((module) => ({ default: module.XlsxPreview })),
)
const ArchivePreview = lazy(() =>
  import('./ArchivePreview').then((module) => ({ default: module.ArchivePreview })),
)

const TEXT_KINDS: PreviewKind[] = ['text', 'markdown', 'csv', 'json']

interface DocumentViewerProps {
  entry: Entry
  onClose: () => void
  onEdit?: (entry: Entry) => void
  onExtract?: (entry: Entry, password?: string) => void
}

export function DocumentViewer({ entry, onClose, onEdit, onExtract }: DocumentViewerProps) {
  const { t } = useTranslation()
  const kind = previewKind(entry)
  const isHtml = kind === 'html'
  const [archivePassword, setArchivePassword] = useState('')

  const htmlQuery = useQuery({
    queryKey: ['preview-text', entry.path, entry.modified, entry.size],
    queryFn: () => fetchPreviewText(entry, 'text', 2 * 1024 * 1024),
    enabled: isHtml,
    retry: false,
    staleTime: 60_000,
  })

  const htmlUrl = useMemo(() => {
    if (!isHtml || !htmlQuery.data) return null
    const parent = dirname(entry.path)
    const parentUrl = parent === '/' ? webdavUrl('/') : `${webdavUrl(parent)}/`
    // webdavUrl 在浏览器里是 /WEBDAV/...，在打包客户端里是绝对地址；直接作为 base 即可。
    const baseTag = `<base href="${parentUrl}">`
    const cleaned = htmlQuery.data.replace(/<base\b[^>]*>/gi, '')
    const withBase = /<head[^>]*>/i.test(cleaned)
      ? cleaned.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`)
      : baseTag + cleaned
    return URL.createObjectURL(new Blob([withBase], { type: 'text/html' }))
  }, [entry.path, htmlQuery.data, isHtml])

  useEffect(() => {
    return () => {
      if (htmlUrl) URL.revokeObjectURL(htmlUrl)
    }
  }, [htmlUrl])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  const renderHtml = () => {
    if (htmlQuery.isLoading) {
      return (
        <div className="dragon-doc-loading">
          <Spin size="large" />
        </div>
      )
    }

    if (htmlQuery.isError) {
      return (
        <div className="dragon-doc-loading">
          <Alert
            type="error"
            showIcon
            message={t('预览失败')}
            description={
              htmlQuery.error instanceof Error
                ? htmlQuery.error.message
                : String(htmlQuery.error)
            }
          />
        </div>
      )
    }

    if (!htmlUrl) {
      return (
        <div className="dragon-doc-loading">
          <Spin size="large" />
        </div>
      )
    }

    return (
      <iframe
        className="dragon-doc-iframe dragon-preview-html"
        src={htmlUrl}
        title={entry.name}
        sandbox="allow-scripts allow-forms allow-popups allow-modals"
      />
    )
  }

  const renderBody = () => {
    if (kind === 'html') return renderHtml()

    if (kind === 'archive') {
      return (
        <Suspense
          fallback={
            <div className="dragon-doc-loading">
              <Spin size="large" />
            </div>
          }
        >
          <ArchivePreview
            entry={entry}
            password={archivePassword}
            onPasswordChange={setArchivePassword}
          />
        </Suspense>
      )
    }

    if (kind === 'pdf' || kind === 'docx' || kind === 'xlsx' || TEXT_KINDS.includes(kind)) {
      return (
        <Suspense
          fallback={
            <div className="dragon-doc-loading">
              <Spin size="large" />
            </div>
          }
        >
          {kind === 'pdf' ? (
            <PdfPreview entry={entry} />
          ) : kind === 'docx' ? (
            <DocxPreview entry={entry} />
          ) : kind === 'xlsx' ? (
            <XlsxPreview entry={entry} />
          ) : (
            <TextPreview entry={entry} kind={kind} />
          )}
        </Suspense>
      )
    }

    return (
      <div className="dragon-doc-loading">
        <Empty description={t('该文件类型暂不支持在线预览，请下载后查看')} />
      </div>
    )
  }

  return (
    <div
      className="dragon-doc-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={entry.name}
    >
      <div className="dragon-doc-header">
        <span className="dragon-doc-title" title={entry.path}>
          {entry.name}
        </span>
        <div className="dragon-doc-actions">
          {onEdit && isTextEditable(entry) && canEditText(entry) && (
            <Button
              type="text"
              icon={<SquarePen size={17} />}
              onClick={() => onEdit(entry)}
            >
              {t('编辑')}
            </Button>
          )}
          {kind === 'archive' && onExtract && (
            <Button
              type="text"
              aria-label={t('解压')}
              icon={<FileArchive size={17} />}
              onClick={() => onExtract(entry, archivePassword || undefined)}
            >
              {t('解压')}
            </Button>
          )}
          <Button
            type="text"
            icon={<Download size={17} />}
            onClick={() => void downloadEntry(entry)}
          >
            {t('下载')}
          </Button>
          <Button
            type="text"
            icon={<X size={19} />}
            aria-label={t('关闭')}
            onClick={onClose}
          />
        </div>
      </div>
      <div className={`dragon-doc-body${kind === 'archive' ? ' dragon-doc-body-flush' : ''}`}>
        {renderBody()}
      </div>
    </div>
  )
}
