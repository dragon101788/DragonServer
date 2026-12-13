/**
 * token 用量按数据量单位展示（1 token 记作 1B），
 * 例如 512B / 12.3KB / 1.4MB / 2.0GB。
 */
export function formatTokenVolume(tokens?: number | null): string {
  const value = Math.max(0, Math.floor(Number(tokens) || 0))
  if (value <= 0) return ''
  if (value < 1024) return `${value}B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)}MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)}GB`
}
