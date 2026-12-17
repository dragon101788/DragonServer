import {
  Cloud,
  File,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Folder,
  HardDrive,
  Image,
  Music,
  Presentation,
  Smartphone,
  Video,
} from 'lucide-react'
import { CLOUD_SOURCE_PATH, isDesktopLocalDevice, isDeviceRoot } from '../../api/device'
import type { Entry } from '../../api/types'

function Glyph({ entry, size }: { entry: Entry; size: number }) {
  if (entry.path === CLOUD_SOURCE_PATH) {
    return <Cloud size={size} strokeWidth={1.8} />
  }
  if (isDeviceRoot(entry.path)) {
    if (isDesktopLocalDevice()) return <HardDrive size={size} strokeWidth={1.8} />
    return entry.path.startsWith('/_sdcard')
      ? <HardDrive size={size} strokeWidth={1.8} />
      : <Smartphone size={size} strokeWidth={1.8} />
  }
  if (entry.type === 'directory') return <Folder size={size} strokeWidth={1.8} />
  const type = entry.contentType.toLowerCase()
  const dot = entry.name.lastIndexOf('.')
  const extension = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : ''
  if (
    type.includes('wordprocessingml') ||
    ['doc', 'docx', 'docm', 'odt', 'rtf'].includes(extension)
  ) {
    return <FileText size={size} strokeWidth={1.8} />
  }
  if (
    type.includes('spreadsheetml') ||
    ['xls', 'xlsx', 'xlsm', 'ods', 'csv'].includes(extension)
  ) {
    return <FileSpreadsheet size={size} strokeWidth={1.8} />
  }
  if (
    type.includes('presentationml') ||
    ['ppt', 'pptx', 'odp'].includes(extension)
  ) {
    return <Presentation size={size} strokeWidth={1.8} />
  }
  if (type === 'application/pdf' || extension === 'pdf') {
    return <FileText size={size} strokeWidth={1.8} />
  }
  if (type.startsWith('image/')) return <Image size={size} strokeWidth={1.8} />
  if (type.startsWith('video/')) return <Video size={size} strokeWidth={1.8} />
  if (type.startsWith('audio/')) return <Music size={size} strokeWidth={1.8} />
  if (
    type.includes('zip') ||
    type.includes('rar') ||
    type.includes('7z') ||
    type.includes('tar') ||
    type.includes('compressed')
  ) {
    return <FileArchive size={size} strokeWidth={1.8} />
  }
  if (
    type.includes('javascript') ||
    type.includes('json') ||
    type.includes('xml') ||
    type.includes('html')
  ) {
    return <FileCode2 size={size} strokeWidth={1.8} />
  }
  if (type.startsWith('text/')) return <FileText size={size} strokeWidth={1.8} />
  return <File size={size} strokeWidth={1.8} />
}

export function FileIcon({ entry, size = 18 }: { entry: Entry; size?: number }) {
  return (
    <span className={`dragon-file-icon${entry.type === 'directory' ? ' directory' : ''}`}>
      <Glyph entry={entry} size={size} />
    </span>
  )
}
