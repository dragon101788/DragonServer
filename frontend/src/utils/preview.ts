import type { Entry } from '../api/types'

export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'html' | 'none'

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

export function previewKind(entry: Entry): PreviewKind {
  if (entry.type === 'directory') return 'none'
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

export function isLightboxMedia(entry: Entry): boolean {
  return previewKind(entry) === 'image'
}

export function isVideoPreview(entry: Entry): boolean {
  return previewKind(entry) === 'video'
}

export function isPreviewable(entry: Entry): boolean {
  return previewKind(entry) !== 'none'
}
