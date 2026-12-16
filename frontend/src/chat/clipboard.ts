/** 从粘贴事件提取剪贴板中的所有文件（截图、从资源管理器复制的各类文件）。 */
export function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const files: File[] = []
  const seen = new Set<string>()
  const add = (file: File | null) => {
    if (!file) return
    const key = `${file.name}:${file.size}:${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    files.push(file)
  }
  for (const item of Array.from(data.items || [])) {
    if (item.kind === 'file') add(item.getAsFile())
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files || [])) add(file)
  }
  return files
}
