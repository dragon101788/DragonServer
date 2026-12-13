import type { Entry } from '../api/types'
import i18n from '../i18n'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / 1024 ** index
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

export function formatDate(value: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(i18n.language === 'en' ? 'en-US' : 'zh-CN', {
    hour12: false,
  })
}

export function typeLabel(entry: Entry): string {
  if (entry.type === 'directory') return i18n.t('文件夹')
  const type = entry.contentType.toLowerCase()
  if (type.startsWith('image/')) return i18n.t('图片')
  if (type.startsWith('video/')) return i18n.t('视频')
  if (type.startsWith('audio/')) return i18n.t('音频')
  if (type === 'application/pdf') return 'PDF'
  if (type.startsWith('text/')) return i18n.t('文本')
  if (
    type.includes('zip') ||
    type.includes('rar') ||
    type.includes('7z') ||
    type.includes('tar') ||
    type.includes('compressed')
  ) {
    return i18n.t('压缩包')
  }
  if (!type || type === 'application/octet-stream') {
    const dot = entry.name.lastIndexOf('.')
    const extension = dot > 0 ? entry.name.slice(dot + 1).toUpperCase() : ''
    return extension && extension !== entry.name.toUpperCase()
      ? i18n.t('{{ext}} 文件', { ext: extension })
      : i18n.t('文件')
  }
  return entry.contentType || i18n.t('文件')
}
