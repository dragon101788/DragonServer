/**
 * 子窗口启动前 URL 整理（必须在创建 HashRouter 之前执行，是 main.tsx 的第一个 import）。
 *
 * 文件夹子窗口打开时 URL 是 dragon://ui/?child=1&openPath=<路径>&view=...
 * HashRouter 用 hash 表示当前目录，这里把 openPath 搬到 hash（#/a/b），
 * 并从查询串中移除 openPath，之后子窗口的地址栏/刷新行为与主窗口完全一致。
 */

const params = new URLSearchParams(window.location.search)

if (params.get('child') === '1') {
  try {
    document.documentElement.dataset.childWindow = 'folder'
  } catch {
    /* 忽略 */
  }
  const openPath = params.get('openPath')
  if (openPath !== null) {
    const normalized = openPath.replace(/\\/g, '/')
    const parts = normalized.split('/').filter((part) => part && part !== '.')
    const hashPath = parts.length
      ? `#/${parts.map((part) => encodeURIComponent(part)).join('/')}`
      : '#/'
    params.delete('openPath')
    const query = params.toString()
    try {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${query ? `?${query}` : ''}${hashPath}`,
      )
    } catch {
      /* 保持原 URL，FilesView 仍会停在根目录 */
    }
  }
} else if (params.has('chatWindow')) {
  try {
    document.documentElement.dataset.childWindow = 'chat'
    document.documentElement.classList.add('dragon-chat-window')
  } catch {
    /* 忽略 */
  }
  // 对话子窗口指定了工作目录（在该位置打开 UI 对话）：把 openPath 搬到 hash 路由，
  // ChatApp 以 hash 中的路径作为 contextPath，复用/新建该目录的会话。
  const openPath = params.get('openPath')
  if (openPath !== null) {
    const normalized = openPath.replace(/\\/g, '/')
    const parts = normalized.split('/').filter((part) => part && part !== '.')
    const hashPath = parts.length
      ? `#/${parts.map((part) => encodeURIComponent(part)).join('/')}`
      : '#/'
    params.delete('openPath')
    const query = params.toString()
    try {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${query ? `?${query}` : ''}${hashPath}`,
      )
    } catch {
      /* 保持原 URL，对话窗口仍可作为普通新对话使用 */
    }
  }
}
