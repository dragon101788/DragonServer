import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, Segmented, Select, Spin } from 'antd'
import { useQuery } from '@tanstack/react-query'
import hljs from 'highlight.js/lib/common'
import 'highlight.js/styles/github-dark.css'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { Entry } from '../../api/types'
import { dirname, webdavUrl } from '../../api/webdav'
import { fetchPreviewBytes } from '../../cache/fileCache'
import { decodeBuffer, languageOf, type PreviewKind } from '../../utils/preview'
import './documentPreview.css'

const MAX_BYTES = 2 * 1024 * 1024
const HIGHLIGHT_LIMIT = 512 * 1024
const JSON_TREE_LIMIT = 256 * 1024
const CSV_MAX_ROWS = 1000
const CSV_MAX_COLUMNS = 50

interface TextPreviewProps {
  entry: Entry
  kind: PreviewKind
}

export interface TextViewerProps {
  name: string
  /** 用于缓存键和切换文件时重置状态。 */
  sourceKey: string
  kind: PreviewKind
  loadBytes: () => Promise<ArrayBuffer>
  /** 把 Markdown 里的相对地址转换成可访问地址；返回 null 时保持原样。 */
  resolveLink?: (relative: string) => string | null
}

function isRelativeUrl(url: string): boolean {
  return Boolean(url) && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(url)
}

/** 把 Markdown 里的相对路径解析成云盘绝对路径。 */
function resolveRelativePath(baseDir: string, relative: string): string {
  let decoded = relative.split('#')[0].split('?')[0]
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    /* 保持原始字符串 */
  }
  const segments = `${baseDir}/${decoded}`.split('/')
  const output: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') output.pop()
    else output.push(segment)
  }
  return `/${output.join('/')}`
}

function CodeView({ text, language }: { text: string; language: string | null }) {
  const highlighted = useMemo(() => {
    if (!language || text.length > HIGHLIGHT_LIMIT) return null
    try {
      return hljs.highlight(text, { language, ignoreIllegals: true }).value
    } catch {
      return null
    }
  }, [text, language])

  const gutter = useMemo(() => {
    const lines = text.split('\n').length
    return Array.from({ length: lines }, (_, index) => index + 1).join('\n')
  }, [text])

  return (
    <div className="dragon-code-view">
      <pre className="dragon-code-gutter" aria-hidden="true">
        {gutter}
      </pre>
      <pre className="dragon-code-body">
        {highlighted ? (
          <code
            className={`hljs language-${language}`}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          <code>{text}</code>
        )}
      </pre>
    </div>
  )
}

function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/, 5).join('\n')
  const candidates = [',', '\t', ';', '|']
  let best = ','
  let bestCount = -1
  for (const candidate of candidates) {
    const count = sample.split(candidate).length - 1
    if (count > bestCount) {
      bestCount = count
      best = candidate
    }
  }
  return best
}

function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
    } else if (char === '"') {
      quoted = true
    } else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (rows.length >= CSV_MAX_ROWS) return rows
    } else {
      field += char
    }
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

function CsvView({ text }: { text: string }) {
  const { t } = useTranslation()
  const { rows, delimiter, truncated, columns } = useMemo(() => {
    const detected = detectDelimiter(text)
    const parsed = parseDelimited(text, detected)
    const maxColumns = parsed.reduce((max, row) => Math.max(max, row.length), 0)
    return {
      rows: parsed.slice(0, CSV_MAX_ROWS),
      delimiter: detected,
      truncated: parsed.length >= CSV_MAX_ROWS,
      columns: Math.min(maxColumns, CSV_MAX_COLUMNS),
    }
  }, [text])

  if (!rows.length) return <div className="dragon-preview-empty">{t('空文件')}</div>

  const [header, ...body] = rows
  return (
    <div className="dragon-csv-wrap">
      {(truncated || columns < Math.max(...rows.map((row) => row.length))) && (
        <div className="dragon-preview-hint">
          {t('表格较大，仅显示前 {{rows}} 行、{{columns}} 列', {
            rows: CSV_MAX_ROWS,
            columns: CSV_MAX_COLUMNS,
          })}
        </div>
      )}
      <table className="dragon-csv-table">
        <thead>
          <tr>
            {Array.from({ length: columns }, (_, index) => (
              <th key={index}>{header[index] ?? ''}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {Array.from({ length: columns }, (_, columnIndex) => (
                <td key={columnIndex}>{row[columnIndex] ?? ''}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="dragon-preview-hint">
        {t('分隔符：{{value}}', { value: delimiter === '\t' ? t('制表符') : delimiter })}
      </div>
    </div>
  )
}

function JsonValue({ value }: { value: unknown }) {
  if (value === null) return <span className="dragon-json-null">null</span>
  if (typeof value === 'string') return <span className="dragon-json-string">"{value}"</span>
  if (typeof value === 'number') return <span className="dragon-json-number">{String(value)}</span>
  if (typeof value === 'boolean') {
    return <span className="dragon-json-boolean">{String(value)}</span>
  }
  return <span className="dragon-json-null">{String(value)}</span>
}

function JsonNode({ name, value, depth }: { name: string | null; value: unknown; depth: number }) {
  const isArray = Array.isArray(value)
  const isObject = !isArray && typeof value === 'object' && value !== null
  if (!isArray && !isObject) {
    return (
      <div className="dragon-json-row" style={{ paddingLeft: depth * 16 }}>
        {name !== null && <span className="dragon-json-key">{name}: </span>}
        <JsonValue value={value} />
      </div>
    )
  }
  const entries: [string, unknown][] = isArray
    ? (value as unknown[]).map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>)
  const summary = isArray ? `[${entries.length}]` : `{${entries.length}}`
  return (
    <details className="dragon-json-node" open={depth < 2} style={{ marginLeft: depth ? 16 : 0 }}>
      <summary>
        {name !== null && <span className="dragon-json-key">{name}: </span>}
        <span className="dragon-json-brace">{summary}</span>
      </summary>
      {entries.map(([key, item]) => (
        <JsonNode key={key} name={key} value={item} depth={depth + 1} />
      ))}
    </details>
  )
}

export function TextViewer({
  name,
  sourceKey,
  kind,
  loadBytes,
  resolveLink,
}: TextViewerProps) {
  const { t } = useTranslation()
  const encodingOptions = useMemo(
    () => [
      { label: t('自动检测'), value: 'auto' },
      { label: 'UTF-8', value: 'utf-8' },
      { label: 'GB18030 / GBK', value: 'gb18030' },
      { label: 'Big5', value: 'big5' },
      { label: 'UTF-16LE', value: 'utf-16le' },
    ],
    [t],
  )
  const query = useQuery({
    queryKey: ['preview-bytes', sourceKey],
    queryFn: () => loadBytes(),
    retry: false,
    staleTime: 60_000,
  })

  const [forcedEncoding, setForcedEncoding] = useState<string | null>(null)
  const [markdownMode, setMarkdownMode] = useState<'preview' | 'source'>('preview')
  const [csvMode, setCsvMode] = useState<'table' | 'source'>('table')
  const [jsonMode, setJsonMode] = useState<'tree' | 'source'>('tree')
  const markdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setForcedEncoding(null)
    setMarkdownMode('preview')
    setCsvMode('table')
    setJsonMode('tree')
  }, [sourceKey])

  const decoded = useMemo(
    () => (query.data ? decodeBuffer(query.data, forcedEncoding) : null),
    [query.data, forcedEncoding],
  )

  const markdownHtml = useMemo(() => {
    if (kind !== 'markdown' || !decoded) return ''
    const raw = marked.parse(decoded.text, { gfm: true, breaks: false }) as string
    return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] })
  }, [decoded, kind])

  const jsonParsed = useMemo(() => {
    if (kind !== 'json' || !decoded) return null
    try {
      return { value: JSON.parse(decoded.text) as unknown, error: null as string | null }
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : String(error) }
    }
  }, [decoded, kind])

  // Markdown 渲染后修正相对图片/链接，并高亮代码块。
  useEffect(() => {
    if (kind !== 'markdown' || markdownMode !== 'preview') return
    const container = markdownRef.current
    if (!container) return
    container.querySelectorAll<HTMLImageElement>('img[src]').forEach((image) => {
      const src = image.getAttribute('src') || ''
      if (isRelativeUrl(src)) {
        const resolved = resolveLink?.(src)
        if (resolved) image.setAttribute('src', resolved)
      }
    })
    container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((anchor) => {
      const href = anchor.getAttribute('href') || ''
      if (isRelativeUrl(href)) {
        const resolved = resolveLink?.(href)
        if (resolved) anchor.setAttribute('href', resolved)
      }
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
    })
    container.querySelectorAll<HTMLElement>('pre code').forEach((block) => {
      try {
        hljs.highlightElement(block)
      } catch {
        /* 未知语言保持原样 */
      }
    })
  }, [sourceKey, kind, markdownHtml, markdownMode, resolveLink])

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
          message={t('预览失败')}
          description={query.error instanceof Error ? query.error.message : String(query.error)}
        />
      </div>
    )
  }

  if (!decoded) return null

  const encodingValue = forcedEncoding ?? 'auto'
  const language = languageOf(name)
  const tooLargeForHighlight = decoded.text.length > HIGHLIGHT_LIMIT

  const renderContent = () => {
    if (kind === 'markdown' && markdownMode === 'preview') {
      return (
        <div className="dragon-markdown-scroll">
          <div
            ref={markdownRef}
            className="dragon-markdown"
            dangerouslySetInnerHTML={{ __html: markdownHtml }}
          />
        </div>
      )
    }

    if (kind === 'csv' && csvMode === 'table') {
      return <CsvView text={decoded.text} />
    }

    if (kind === 'json' && jsonMode === 'tree') {
      if (jsonParsed?.error) {
        return (
          <div className="dragon-json-wrap">
            <Alert type="warning" showIcon message={t('JSON 解析失败，已显示原文')} description={jsonParsed.error} />
            <CodeView text={decoded.text} language="json" />
          </div>
        )
      }
      if (decoded.text.length > JSON_TREE_LIMIT) {
        return (
          <div className="dragon-json-wrap">
            <div className="dragon-preview-hint">{t('JSON 较大，已改为原文显示')}</div>
            <CodeView text={decoded.text} language="json" />
          </div>
        )
      }
      return (
        <div className="dragon-json-tree">
          <JsonNode name={null} value={jsonParsed?.value} depth={0} />
        </div>
      )
    }

    return <CodeView text={decoded.text} language={kind === 'markdown' ? 'markdown' : language} />
  }

  return (
    <div className="dragon-text-viewer">
      <div className="dragon-preview-toolbar">
        <Select
          size="small"
          value={encodingValue}
          options={encodingOptions}
          onChange={(value) => setForcedEncoding(value === 'auto' ? null : value)}
          popupMatchSelectWidth={false}
        />
        <span className="dragon-preview-encoding">
          {forcedEncoding
            ? t('手动编码')
            : t('检测：{{encoding}}', { encoding: decoded.encoding.toUpperCase() })}
        </span>
        {tooLargeForHighlight && <span className="dragon-preview-hint">{t('文件较大，已关闭语法高亮')}</span>}
        <span className="dragon-preview-spacer" />
        {kind === 'markdown' && (
          <Segmented
            size="small"
            value={markdownMode}
            options={[
              { label: t('预览'), value: 'preview' },
              { label: t('源码'), value: 'source' },
            ]}
            onChange={(value) => setMarkdownMode(value as 'preview' | 'source')}
          />
        )}
        {kind === 'csv' && (
          <Segmented
            size="small"
            value={csvMode}
            options={[
              { label: t('表格'), value: 'table' },
              { label: t('原文'), value: 'source' },
            ]}
            onChange={(value) => setCsvMode(value as 'table' | 'source')}
          />
        )}
        {kind === 'json' && (
          <Segmented
            size="small"
            value={jsonMode}
            options={[
              { label: t('树形'), value: 'tree' },
              { label: t('原文'), value: 'source' },
            ]}
            onChange={(value) => setJsonMode(value as 'tree' | 'source')}
          />
        )}
      </div>
      <div className="dragon-preview-body">{renderContent()}</div>
    </div>
  )
}

export function TextPreview({ entry, kind }: TextPreviewProps) {
  const sourceKey = `${entry.path}|${entry.modified}|${entry.size}`
  return (
    <TextViewer
      name={entry.name}
      sourceKey={sourceKey}
      kind={kind}
      loadBytes={() => fetchPreviewBytes(entry, 'text', MAX_BYTES)}
      resolveLink={(relative) => webdavUrl(resolveRelativePath(dirname(entry.path), relative))}
    />
  )
}
