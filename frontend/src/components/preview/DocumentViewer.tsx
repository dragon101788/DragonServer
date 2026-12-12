import { useEffect, useMemo } from 'react'
import { Alert, Button, Empty, Spin } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { Download, X } from 'lucide-react'
import type { Entry } from '../../api/types'
import { dirname, download, fetchText, webdavUrl } from '../../api/webdav'
import { previewKind } from '../../utils/preview'

interface DocumentViewerProps {
  entry: Entry
  onClose: () => void
}

export function DocumentViewer({ entry, onClose }: DocumentViewerProps) {
  const kind = previewKind(entry)
  const needText = kind === 'text' || kind === 'html'

  const contentQuery = useQuery({
    queryKey: ['preview-text', entry.path],
    queryFn: () => fetchText(entry.path),
    enabled: needText,
    retry: false,
    staleTime: 60_000,
  })

  const htmlUrl = useMemo(() => {
    if (kind !== 'html' || !contentQuery.data) return null
    const parent = dirname(entry.path)
    const parentUrl = parent === '/' ? webdavUrl('/') : `${webdavUrl(parent)}/`
    // webdavUrl 在浏览器里是 /WEBDAV/...，在打包客户端里是绝对地址；直接作为 base 即可。
    const baseTag = `<base href="${parentUrl}">`
    const cleaned = contentQuery.data.replace(/<base\b[^>]*>/gi, '')
    const withBase = /<head[^>]*>/i.test(cleaned)
      ? cleaned.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`)
      : baseTag + cleaned
    return URL.createObjectURL(new Blob([withBase], { type: 'text/html' }))
  }, [contentQuery.data, entry.path, kind])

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

  const renderBody = () => {
    if (needText && contentQuery.isLoading) {
      return (
        <div className="dragon-doc-loading">
          <Spin size="large" />
        </div>
      )
    }

    if (needText && contentQuery.isError) {
      return (
        <div className="dragon-doc-loading">
          <Alert
            type="error"
            showIcon
            message="预览失败"
            description={
              contentQuery.error instanceof Error
                ? contentQuery.error.message
                : String(contentQuery.error)
            }
          />
        </div>
      )
    }

    if (kind === 'audio') {
      return (
        <div className="dragon-doc-audio">
          <audio src={webdavUrl(entry.path)} controls autoPlay />
        </div>
      )
    }

    if (kind === 'pdf') {
      return (
        <iframe
          className="dragon-doc-iframe"
          src={webdavUrl(entry.path)}
          title={entry.name}
        />
      )
    }

    if (kind === 'text') {
      return <pre className="dragon-preview-text">{contentQuery.data}</pre>
    }

    if (kind === 'html') {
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

    return (
      <div className="dragon-doc-loading">
        <Empty description="该文件类型暂不支持在线预览，请下载后查看" />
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
          <Button
            type="text"
            icon={<Download size={17} />}
            onClick={() => download(entry.path)}
          >
            下载
          </Button>
          <Button
            type="text"
            icon={<X size={19} />}
            aria-label="关闭"
            onClick={onClose}
          />
        </div>
      </div>
      <div className="dragon-doc-body">{renderBody()}</div>
    </div>
  )
}
