/** 对话显示偏好，保存在当前设备。 */
const FOLD_THINKING_KEY = 'dragon.chat.foldThinking'
// 旧版「完全隐藏思考过程」的开关；迁移为折叠语义，避免历史设置失效。
const LEGACY_HIDE_THINKING_KEY = 'dragon.chat.hideThinking'

/** 思考过程是否默认折叠（默认随输出展开）。 */
export function readFoldThinking(): boolean {
  try {
    const stored = localStorage.getItem(FOLD_THINKING_KEY)
    if (stored !== null) return stored === '1'
    if (localStorage.getItem(LEGACY_HIDE_THINKING_KEY) === '1') {
      localStorage.setItem(FOLD_THINKING_KEY, '1')
      localStorage.removeItem(LEGACY_HIDE_THINKING_KEY)
      return true
    }
  } catch {
    // 隐私模式下 localStorage 不可用，按默认处理。
  }
  return false
}

export function writeFoldThinking(value: boolean) {
  try {
    localStorage.setItem(FOLD_THINKING_KEY, value ? '1' : '0')
    localStorage.removeItem(LEGACY_HIDE_THINKING_KEY)
  } catch {
    // 隐私模式下 localStorage 不可用，忽略即可。
  }
}
