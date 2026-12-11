import { useEffect, useMemo } from 'react'
import { Alert, Button, Empty, Modal, Spin } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import type { Entry } from '../../api/types'
import { dirname, download, fetchText, webdavUrl } from '../../api/webdav'

type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'html' | 'none'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'flv', 'wmv'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'wma'])
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'log', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'scss', 'less', 'xml', 'yml', 'yaml', 'ini', 'conf', 'toml', 'py', 'java',
  'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sh', 'bat', 'ps1', 'sql', 'csv', 'env',
])

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

function previewKind(entry: Entry): PreviewKind {
  const type = entry.contentType.toLowerCase()
  const extension = extensionOf(entry.name)

  if (type.includes('html') || extension === 'html' || extension === 'htm') return 'html'
  if (type.startsWith('image/') || IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (type.startsWith('video/') || VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (type.startsWith('audio/') || AUDIO_EXTENSIONS.has(extension)) return 'audio'
  if (type === 'application/pdf' || extension === 'pdf') return 'pdf'
  if (
    type.startsWith('text/') ||
    TEXT_EXTENSIONS.has(extension) ||
    type.includes('json') ||
    type.includes('xml') ||
    type.includes('javascript')
  ) {
    return 'text'
  }
  return 'none'
}

interface PreviewModalProps {
  entry: Entry
  onClose: () => void
}

export function PreviewModal({ entry, onClose }: PreviewModalProps) {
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
    const baseTag = `<base href="${window.location.origin}${parentUrl}">`
    const cleaned = contentQuery.data.replace(/<base\b[^>]*>/gi, '')
    const withBase = /<head[^>]*>/i.test(cleaned)
      ? cleaned.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`)
      : baseTag + cleaned
    const blob = new Blob([withBase], { type: 'text/html' })
    return URL.createObjectURL(blob)
  }, [contentQuery.data, entry.path, kind])

  useEffect(() => {
    return () => {
      if (htmlUrl) URL.revokeObjectURL(htmlUrl)
    }
  }, [htmlUrl])

  const renderBody = () => {
    if (needText && contentQuery.isLoading) {
      return (
        <div className="dragon-preview-loading">
          <Spin size="large" />
        </div>
      )
    }

    if (needText && contentQuery.isError) {
      return (
        <div className="dragon-preview-loading">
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

    if (kind === 'image') {
      return <img src={webdavUrl(entry.path)} alt={entry.name} />
    }
    if (kind === 'video') {
      return <video src={webdavUrl(entry.path)} controls autoPlay />
    }
    if (kind === 'audio') {
      return <audio src={webdavUrl(entry.path)} controls autoPlay />
    }
    if (kind === 'pdf') {
      return (
        <iframe
          className="dragon-preview-iframe"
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
          <div className="dragon-preview-loading">
            <Spin size="large" />
          </div>
        )
      }
      return (
        <iframe
          className="dragon-preview-iframe dragon-preview-html"
          src={htmlUrl}
          title={entry.name}
          sandbox="allow-scripts allow-forms allow-popups allow-modals"
        />
      )
    }

    return (
      <div className="dragon-preview-empty">
        <Empty description="该文件类型暂不支持在线预览，请下载后查看" />
      </div>
    )
  }

  return (
    <Modal
      open
      title={entry.name}
      width="min(1100px, 94vw)"
      style={{ top: 24 }}
      onCancel={onClose}
      footer={[
        <Button key="download" icon={<Download size={15} />} onClick={() => download(entry.path)}>
          下载
        </Button>,
        <Button key="close" type="primary" onClick={onClose}>
          关闭
        </Button>,
      ]}
    >
      <div className="dragon-preview-body">{renderBody()}</div>
    </Modal>
  )
}
