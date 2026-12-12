import { useMemo } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'

marked.setOptions({ gfm: true, breaks: true })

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

export default function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    if (!text) return ''
    const raw = marked.parse(text) as string
    return DOMPurify.sanitize(raw)
  }, [text])

  return <div className="dragon-md" dangerouslySetInnerHTML={{ __html: html }} />
}
