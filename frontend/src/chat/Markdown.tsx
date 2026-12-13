import { useMemo, type MouseEvent } from 'react'
import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/common'
import { marked } from 'marked'

marked.setOptions({ gfm: true, breaks: true })

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 代码块用 highlight.js 着色；未知语言保持纯文本。 */
const renderer = new marked.Renderer()
renderer.code = ({ text, lang }) => {
  const language = (lang || '').trim().split(/\s+/)[0].toLowerCase()
  const valid = language && hljs.getLanguage(language) ? language : ''
  const body = valid
    ? hljs.highlight(text, { language: valid, ignoreIllegals: true }).value
    : escapeHtml(text)
  const label = valid || 'text'
  const langClass = valid ? `language-${valid}` : 'language-plaintext'
  return `<pre class="dragon-md-code" data-lang="${label}">`
    + `<code class="hljs ${langClass}">${body}</code></pre>`
}
marked.use({ renderer })

/** AI 推送 APK 安装的链接协议，形如 [安装 xx.apk](dragon-apk:/云盘/路径.apk)。 */
const APK_LINK_SCHEME = 'dragon-apk:'

// DOMPurify 默认会剥掉自定义协议，这里显式放行（其余规则保持不变）。
const SAFE_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|dragon-apk):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

let hookInstalled = false
if (!hookInstalled) {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })
  hookInstalled = true
}

/**
 * 解析结果按原文缓存：切换会话时消息组件会整体卸载重挂，
 * 没有这层缓存就要把所有历史 Markdown 重新解析一遍，长会话会明显卡顿。
 */
const HTML_CACHE_LIMIT = 400
const htmlCache = new Map<string, string>()

function renderHtml(text: string): string {
  const cached = htmlCache.get(text)
  if (cached !== undefined) {
    // 刷新 LRU 顺序。
    htmlCache.delete(text)
    htmlCache.set(text, cached)
    return cached
  }
  const raw = marked.parse(text) as string
  const html = DOMPurify.sanitize(raw, { ALLOWED_URI_REGEXP: SAFE_URI })
  htmlCache.set(text, html)
  while (htmlCache.size > HTML_CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value
    if (oldest === undefined) break
    htmlCache.delete(oldest)
  }
  return html
}

export default function Markdown({
  text,
  onInstallApk,
}: {
  text: string
  /** 点击 dragon-apk: 链接时触发；不传则按普通链接处理。 */
  onInstallApk?: (path: string, name: string) => void
}) {
  const html = useMemo(() => renderHtml(text), [text])

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!onInstallApk) return
    const anchor = (event.target as HTMLElement).closest?.('a')
    if (!anchor) return
    const href = anchor.getAttribute('href') || ''
    if (!href.toLowerCase().startsWith(APK_LINK_SCHEME)) return
    event.preventDefault()
    let decoded = href.slice(APK_LINK_SCHEME.length)
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      // 保持原文，交给正常链接行为
    }
    // 允许用 | 附带显示名：dragon-apk:/path/to.apk|文件名.apk
    const separator = decoded.indexOf('|')
    const path = (separator >= 0 ? decoded.slice(0, separator) : decoded).trim()
    const explicitName = separator >= 0 ? decoded.slice(separator + 1).trim() : ''
    if (!path) return
    const fallbackName = path.split('/').filter(Boolean).pop() || 'app.apk'
    onInstallApk(path, explicitName || fallbackName)
  }

  return (
    <div
      className="dragon-md"
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
