import { useEffect, useRef, useState } from 'react'
import { Alert, Spin } from 'antd'
import { ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { Entry } from '../../api/types'
import { webdavUrl } from '../../api/webdav'

GlobalWorkerOptions.workerSrc = workerUrl

const CMAP_URL = `${import.meta.env.BASE_URL}pdfjs/cmaps/`
const STANDARD_FONTS_URL = `${import.meta.env.BASE_URL}pdfjs/standard_fonts/`
const MIN_ZOOM = 0.5
const MAX_ZOOM = 3

interface PdfPreviewProps {
  entry: Entry
}

export function PdfPreview({ entry }: PdfPreviewProps) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [width, setWidth] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // 加载文档；切换文件时销毁旧的 loading task。
  useEffect(() => {
    let cancelled = false
    setDocument(null)
    setPage(1)
    setZoom(1)
    setLoading(true)
    setError(null)
    const task = getDocument({
      url: webdavUrl(entry.path),
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONTS_URL,
    })
    task.promise
      .then((loaded) => {
        if (cancelled) return
        setDocument(loaded)
        setLoading(false)
      })
      .catch((loadError: unknown) => {
        if (cancelled) return
        const message =
          loadError instanceof Error ? loadError.message : String(loadError)
        setError(message)
        setLoading(false)
      })
    return () => {
      cancelled = true
      void task.destroy()
    }
  }, [entry.path])

  // 跟随容器宽度，缩放默认铺满宽度。
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const update = () => setWidth(container.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(container)
    return () => observer.disconnect()
  }, [document])

  // 渲染当前页。
  useEffect(() => {
    if (!document || !width) return
    let cancelled = false
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null

    document
      .getPage(page)
      .then((pdfPage) => {
        if (cancelled) return
        const canvas = canvasRef.current
        if (!canvas) return
        const context = canvas.getContext('2d')
        if (!context) return

        const base = pdfPage.getViewport({ scale: 1 })
        const fitScale = Math.max(0.1, (width - 32) / base.width)
        const pixelRatio = Math.min(2, window.devicePixelRatio || 1)
        const viewport = pdfPage.getViewport({ scale: fitScale * zoom * pixelRatio })
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        canvas.style.width = `${Math.floor(viewport.width / pixelRatio)}px`
        canvas.style.height = `${Math.floor(viewport.height / pixelRatio)}px`

        renderTask = pdfPage.render({ canvasContext: context, canvas, viewport })
        return renderTask.promise.catch((renderError: unknown) => {
          if (cancelled) return
          const name = (renderError as { name?: string } | null)?.name
          if (name === 'RenderingCancelledException') return
          setError(renderError instanceof Error ? renderError.message : String(renderError))
        })
      })
      .catch((pageError: unknown) => {
        if (cancelled) return
        setError(pageError instanceof Error ? pageError.message : String(pageError))
      })

    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [document, page, zoom, width])

  const goToPage = (next: number) => {
    if (!document) return
    const target = Math.min(Math.max(1, next), document.numPages)
    if (target === page) return
    setPage(target)
    scrollRef.current?.scrollTo({ top: 0, left: 0 })
  }

  if (error) {
    return (
      <div className="dragon-doc-loading">
        <Alert type="error" showIcon message="PDF 预览失败" description={error} />
      </div>
    )
  }

  return (
    <div className="dragon-pdf-viewer">
      <div className="dragon-pdf-toolbar">
        <button
          type="button"
          className="dragon-pdf-btn"
          aria-label="上一页"
          disabled={!document || page <= 1}
          onClick={() => goToPage(page - 1)}
        >
          <ChevronLeft size={18} />
        </button>
        <span className="dragon-pdf-pages">
          {document ? `${page} / ${document.numPages}` : '—'}
        </span>
        <button
          type="button"
          className="dragon-pdf-btn"
          aria-label="下一页"
          disabled={!document || page >= document.numPages}
          onClick={() => goToPage(page + 1)}
        >
          <ChevronRight size={18} />
        </button>
        <span className="dragon-pdf-spacer" />
        <button
          type="button"
          className="dragon-pdf-btn"
          aria-label="缩小"
          disabled={zoom <= MIN_ZOOM}
          onClick={() => setZoom((value) => Math.max(MIN_ZOOM, value - 0.25))}
        >
          <Minus size={17} />
        </button>
        <span className="dragon-pdf-zoom">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="dragon-pdf-btn"
          aria-label="放大"
          disabled={zoom >= MAX_ZOOM}
          onClick={() => setZoom((value) => Math.min(MAX_ZOOM, value + 0.25))}
        >
          <Plus size={17} />
        </button>
      </div>
      <div className="dragon-pdf-scroll" ref={scrollRef}>
        {loading && (
          <div className="dragon-pdf-loading">
            <Spin size="large" />
          </div>
        )}
        <canvas ref={canvasRef} className="dragon-pdf-canvas" />
      </div>
    </div>
  )
}
