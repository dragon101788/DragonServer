import type { DragonAuxWindowInfo } from '../types/desktop'
import i18n from '../i18n'

/**
 * 桌面客户端多窗口子窗口工具。
 *
 * - 文件夹窗口：dragon://ui/?child=1&winKind=folder&openPath=...&view=list
 *   独立维护自己的当前目录/历史，可直接在多个窗口之间复制粘贴对拷。
 * - 对话窗口：dragon://ui/?chatWindow=1[&conv=<id>|&new=1]
 *   独立运行一份 ChatApp，按窗口分别订阅/展示不同对话。
 *
 * 旧版客户端（apiVersion < 3）只允许主窗口打开辅助窗口，且子窗口无法使用自绘标题栏，
 * 这里自动降级为系统原生边框；新版客户端使用无边框窗口，并支持按 id 记忆位置/多屏恢复。
 */

export type ChildWindowKind = 'folder' | 'chat'

const FOLDER_ID_PREFIX = 'folder-'
const CHAT_ID_PREFIX = 'chat-'
const MAX_SLOT = 9

function params(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams()
  return new URLSearchParams(window.location.search)
}

export function isChildAppWindow(): boolean {
  const query = params()
  return query.get('child') === '1' || query.has('chatWindow')
}

export function isFolderChildWindow(): boolean {
  return params().get('child') === '1'
}

export function isChatChildWindow(): boolean {
  return params().has('chatWindow')
}

/** 新版桌面客户端支持无边框子窗口自绘标题栏、子窗口再开窗、按窗口 id 记忆位置。 */
export function supportsFramelessChildWindow(): boolean {
  return (window.dragonDesktop?.apiVersion ?? 0) >= 3
}

/** 当前窗口是否应使用无边框自绘标题栏（主窗口始终启用；子窗口仅新版客户端启用）。 */
export function isFramelessDesktopWindow(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.dragonDesktop?.minimizeWindow !== 'function') return false
  if (!isChildAppWindow()) return true
  return supportsFramelessChildWindow()
}

/** 当前客户端是否支持打开新的文件夹/对话窗口。 */
export function canOpenMultiWindow(): boolean {
  if (typeof window === 'undefined') return false
  const bridge = window.dragonDesktop
  if (!bridge?.isDesktop || typeof bridge.openAuxWindow !== 'function') return false
  if (window.DragonAndroid) return false
  if (params().get('embed') === '1') return false
  return true
}

function normalizeVirtualPath(value: string): string {
  const parts = String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.')
  return parts.length ? `/${parts.join('/')}` : '/'
}

function pathLabel(path: string): string {
  const normalized = normalizeVirtualPath(path)
  if (normalized === '/') return ''
  const parts = normalized.split('/').filter(Boolean)
  const last = parts[parts.length - 1] || ''
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

function currentBackgroundColor(): string {
  try {
    const theme = document.documentElement.dataset.theme
    return theme === 'dark' ? '#0f1419' : '#f2f3f5'
  } catch {
    return '#f2f3f5'
  }
}

async function allocateWindowId(kind: ChildWindowKind): Promise<string> {
  const prefix = kind === 'folder' ? FOLDER_ID_PREFIX : CHAT_ID_PREFIX
  const used = new Set<string>()
  try {
    const result = await window.dragonDesktop?.listAuxWindows?.()
    if (result?.ok && Array.isArray(result.windows)) {
      for (const item of result.windows) {
        if (item && typeof item.id === 'string') used.add(item.id)
      }
    }
  } catch {
    /* 旧客户端/权限不足时退回随机 id */
  }
  for (let index = 1; index <= MAX_SLOT; index += 1) {
    const id = `${prefix}${index}`
    if (!used.has(id)) return id
  }
  return `${prefix}${Date.now().toString(36)}`
}

export interface OpenChildWindowResult {
  ok: boolean
  id?: string
  error?: string
}

/** 在新的独立窗口中打开指定目录（文件夹对拷 / 多屏协同）。 */
export async function openFolderInNewWindow(
  path: string,
  view?: 'list' | 'grid' | 'photos',
): Promise<OpenChildWindowResult> {
  const bridge = window.dragonDesktop
  if (!bridge?.openAuxWindow) {
    return { ok: false, error: i18n.t('当前客户端版本不支持多窗口，请更新桌面客户端') }
  }
  const normalized = normalizeVirtualPath(path)
  const id = await allocateWindowId('folder')
  const label = pathLabel(normalized)
  try {
    const result = await bridge.openAuxWindow({
      id,
      query: {
        child: '1',
        winKind: 'folder',
        openPath: normalized,
        view: view || 'list',
      },
      title: label ? `${label} - ${i18n.t('Dragon 云盘')}` : i18n.t('Dragon 云盘'),
      width: 1180,
      height: 780,
      minWidth: 640,
      minHeight: 420,
      resizable: true,
      minimizable: true,
      maximizable: true,
      frame: !supportsFramelessChildWindow(),
      rememberBounds: true,
      backgroundColor: currentBackgroundColor(),
    })
    if (!result?.ok) {
      return {
        ok: false,
        error: result?.error === 'forbidden'
          ? i18n.t('当前客户端版本较低，请更新桌面客户端后再打开新窗口')
          : result?.error || i18n.t('打开新窗口失败'),
      }
    }
    return { ok: true, id: result.id || id }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : i18n.t('打开新窗口失败') }
  }
}

/** 在新的独立窗口中打开 AI 对话（指定对话、空白新对话，或指定工作目录）。 */
export async function openChatInNewWindow(options?: {
  conversationId?: string | null
  newConversation?: boolean
  /** 在该目录打开对话：子窗口工作目录 = 指定云盘目录（复用已有对话，没有则新建）。 */
  contextPath?: string | null
}): Promise<OpenChildWindowResult> {
  const bridge = window.dragonDesktop
  if (!bridge?.openAuxWindow) {
    return { ok: false, error: i18n.t('当前客户端版本不支持多窗口，请更新桌面客户端') }
  }
  const id = await allocateWindowId('chat')
  const query: Record<string, string | number | boolean> = { chatWindow: '1' }
  const contextPath = options?.contextPath ? normalizeVirtualPath(options.contextPath) : ''
  if (options?.conversationId) query.conv = options.conversationId
  else if (options?.newConversation) query.new = '1'
  else if (contextPath) query.openPath = contextPath
  const contextLabel = contextPath ? pathLabel(contextPath) : ''
  try {
    const result = await bridge.openAuxWindow({
      id,
      query,
      title: contextLabel ? `${contextLabel} · ${i18n.t('AI 对话')}` : `${i18n.t('AI 对话')} · DragonClient`,
      width: 1020,
      height: 780,
      minWidth: 600,
      minHeight: 460,
      resizable: true,
      minimizable: true,
      maximizable: true,
      frame: !supportsFramelessChildWindow(),
      rememberBounds: true,
      backgroundColor: currentBackgroundColor(),
    })
    if (!result?.ok) {
      return {
        ok: false,
        error: result?.error === 'forbidden'
          ? i18n.t('当前客户端版本较低，请更新桌面客户端后再打开新窗口')
          : result?.error || i18n.t('打开新窗口失败'),
      }
    }
    return { ok: true, id: result.id || id }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : i18n.t('打开新窗口失败') }
  }
}

let infoPromise: Promise<DragonAuxWindowInfo | null> | null = null
let lastSentTitle = ''

function getOwnWindowInfo(): Promise<DragonAuxWindowInfo | null> {
  if (!isChildAppWindow()) return Promise.resolve(null)
  if (!infoPromise) {
    infoPromise = Promise.resolve()
      .then(() => window.dragonDesktop?.getAuxWindowInfo?.())
      .then((info) => info || null)
      .catch(() => null)
  }
  return infoPromise
}

/** 更新当前子窗口的文档标题和主进程窗口标题（任务栏 / Alt+Tab 显示）。 */
export function setChildWindowTitle(title: string): void {
  const next = title || 'DragonClient'
  if (typeof document !== 'undefined' && document.title !== next) {
    document.title = next
  }
  if (!isChildAppWindow()) return
  if (lastSentTitle === next) return
  lastSentTitle = next
  void getOwnWindowInfo().then((info) => {
    if (!info?.id) return
    void window.dragonDesktop?.updateAuxWindow?.(info.id, { title: next }).catch(() => undefined)
  })
}

/** 判断当前窗口是否为正在浏览云盘/本机的文件夹子窗口。 */
export function isFolderWindowKind(): boolean {
  return params().get('winKind') === 'folder'
}
