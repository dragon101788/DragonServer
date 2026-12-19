import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button, Progress } from 'antd'
import { isAndroidDevice } from '../api/device'
import { serverOrigin } from '../api/http'
import type {
  DragonAppUpdateResult,
  DragonUpdateProgress,
  DragonUpdatesResult,
} from '../types/desktop'

type DesktopDownloadStatus = 'idle' | 'downloading' | 'done' | 'canceled' | 'error'

interface DesktopDownloadState {
  version: string
  status: DesktopDownloadStatus
  percent: number
  path: string
  error: string
}

const INITIAL_DOWNLOAD_STATE: DesktopDownloadState = {
  version: '',
  status: 'idle',
  percent: 0,
  path: '',
  error: '',
}

let downloadState: DesktopDownloadState = INITIAL_DOWNLOAD_STATE
const downloadListeners = new Set<() => void>()

function setDownloadState(patch: Partial<DesktopDownloadState>): void {
  downloadState = { ...downloadState, ...patch }
  for (const listener of downloadListeners) listener()
}

function subscribeDownload(listener: () => void): () => void {
  downloadListeners.add(listener)
  return () => {
    downloadListeners.delete(listener)
  }
}

function getDownloadSnapshot(): DesktopDownloadState {
  return downloadState
}

function prepareDownloadState(version: string): void {
  if (downloadState.version === version) return
  setDownloadState({ ...INITIAL_DOWNLOAD_STATE, version })
}

function normalizeNotes(notes: unknown): string[] {
  if (Array.isArray(notes)) {
    return notes.map((item) => String(item ?? '').trim()).filter(Boolean)
  }
  if (typeof notes === 'string') {
    return notes
      .split(/\r?\n/)
      .map((item) => item.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim())
      .filter(Boolean)
  }
  return []
}

function ReleaseNoteList({ notes }: { notes: string[] }) {
  const { t } = useTranslation()
  if (!notes.length) return null
  return (
    <div className="dragon-update-notes">
      <div className="dragon-update-notes-title">{t('更新内容')}</div>
      <ul>
        {notes.map((note, index) => (
          <li key={`${index}-${note}`}>{note}</li>
        ))}
      </ul>
    </div>
  )
}

async function resolveReleaseNotes(app: DragonAppUpdateResult): Promise<string[]> {
  const direct = normalizeNotes(app.notes)
  if (direct.length) return direct
  if (!app.version) return []
  try {
    const response = await fetch(`${serverOrigin()}/client_release/latest.json`, {
      cache: 'no-store',
    })
    if (!response.ok) return []
    const manifest = (await response.json()) as {
      desktop?: { version?: string; notes?: unknown }
      android?: { version?: string; notes?: unknown }
    }
    const platform = isAndroidDevice() ? 'android' : 'desktop'
    const entry = manifest?.[platform]
    if (entry && (!entry.version || entry.version === app.version)) {
      return normalizeNotes(entry.notes)
    }
  } catch {
    /* 旧版客户端未透传 notes 时尝试从发布清单补拉 */
  }
  return []
}

function DesktopUpdateDownloadContent({ autoStart = false }: { autoStart?: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const state = useSyncExternalStore(
    subscribeDownload,
    getDownloadSnapshot,
    () => INITIAL_DOWNLOAD_STATE,
  )
  const autoStartedRef = useRef(false)

  const startDownload = async () => {
    const desktop = window.dragonDesktop
    if (typeof desktop?.downloadUpdate !== 'function') return
    setDownloadState({ status: 'downloading', percent: 0, path: '', error: '' })
    try {
      const result = await desktop.downloadUpdate()
      if (result?.status === 'downloaded') {
        setDownloadState({ status: 'done', percent: 100, path: result.path || '' })
      } else if (result?.status === 'canceled') {
        setDownloadState({ status: 'canceled' })
      } else if (result?.status === 'latest') {
        setDownloadState({ status: 'idle' })
        message.success(t('已是最新版本'))
      } else {
        setDownloadState({
          status: 'error',
          error: result?.error || t('未知错误'),
        })
      }
    } catch (error) {
      setDownloadState({
        status: 'error',
        error: error instanceof Error ? error.message : t('未知错误'),
      })
    }
  }

  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return
    autoStartedRef.current = true
    void startDownload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart])

  const cancelDownload = () => {
    window.dragonDesktop?.cancelDownloadUpdate?.()
  }

  const openDownloadsFolder = async () => {
    try {
      const result = await window.dragonDesktop?.openDownloadsFolder?.()
      if (result && !result.ok) {
        message.error(result.error || t('无法打开下载目录'))
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('无法打开下载目录'))
    }
  }

  const openInstallFolder = async () => {
    const desktop = window.dragonDesktop
    if (typeof desktop?.openInstallFolder !== 'function') {
      message.error(t('当前客户端版本不支持打开现有目录，请手动打开 DragonClient 目录'))
      return
    }
    try {
      const result = await desktop.openInstallFolder()
      if (result && !result.ok) {
        message.error(result.error || t('无法打开现有目录'))
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('无法打开现有目录'))
    }
  }

  const quitApp = () => {
    const desktop = window.dragonDesktop
    if (typeof desktop?.quitApp !== 'function') {
      message.warning(t('当前客户端版本不支持从此处退出，请从托盘图标菜单退出'))
      return
    }
    desktop.quitApp()
  }

  if (state.status === 'downloading') {
    return (
      <div>
        <div>{t('正在下载客户端更新 {{percent}}%', { percent: state.percent })}</div>
        <Progress percent={state.percent} status="active" />
        <Button size="small" onClick={cancelDownload}>
          {t('取消下载')}
        </Button>
      </div>
    )
  }
  if (state.status === 'done') {
    return (
      <div>
        <div>
          {t('已下载完成，更新包已保存到「下载」目录：{{path}}', {
            path: state.path,
          })}
        </div>
        <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button size="small" type="primary" onClick={openDownloadsFolder}>
            {t('打开下载目录')}
          </Button>
          <Button size="small" onClick={() => void openInstallFolder()}>
            {t('打开现有目录')}
          </Button>
          <Button size="small" danger onClick={quitApp}>
            {t('退出程序')}
          </Button>
        </div>
      </div>
    )
  }
  if (state.status === 'canceled') {
    return (
      <div>
        <div>{t('已取消下载')}</div>
        <div style={{ marginTop: 8 }}>
          <Button size="small" type="primary" onClick={startDownload}>
            {t('重新下载')}
          </Button>
        </div>
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div>
        <div>{t('下载更新包失败：{{error}}', { error: state.error })}</div>
        <div style={{ marginTop: 8 }}>
          <Button size="small" type="primary" onClick={startDownload}>
            {t('重试')}
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div>
      <div>{t('当前为便携版，可下载更新包到「下载」目录，解压替换原目录即可。')}</div>
      <div style={{ marginTop: 8 }}>
        <Button size="small" type="primary" onClick={startDownload}>
          {t('下载更新包')}
        </Button>
      </div>
    </div>
  )
}

const UPDATE_FLASH_KEY = 'dragon.updateFlash'
const UI_FLASH_KEY = 'dragon.uiUpdateFlash'
const CHECK_EVENT = 'dragon:check-updates'
const CHECK_MESSAGE_KEY = 'dragon-update-check'

interface UpdateFlash {
  uiUpdated?: boolean
  app?: DragonAppUpdateResult | null
  manual?: boolean
}

interface ClientUpdateDetail {
  update_kind?: string
  version?: string
  built_at?: number
  notes?: string[]
}

/**
 * 客户端（安卓 / DragonClient）更新提示。
 * - 启动后静默检查一次界面热更新；发现更新立即安装并刷新。
 * - 菜单「检查更新」执行界面热更新，并检查桌面端是否有新的完整便携包：
 *   有则提示，由用户点按钮下载到系统「下载」目录，不再自动替换/重启。
 */
export default function UiUpdateNotifier() {
  const { t } = useTranslation()
  const { notification, message, modal } = AntdApp.useApp()
  const checkingRef = useRef(false)
  const handledUpdatesRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const presentAppResult = async (app: DragonAppUpdateResult) => {
      if (app.status === 'busy') {
        message.info(t('正在检查更新…'))
        return
      }
      const notes = await resolveReleaseNotes(app)
      const showNotesNotice = () => {
        if (!notes.length) return
        notification.info({
          key: 'dragon-app-update',
          message: t('发现客户端新版本 {{version}}', {
            version: app.version || '',
          }),
          description: <ReleaseNoteList notes={notes} />,
          duration: 12,
        })
      }
      if (app.status === 'available') {
        const desktop = window.dragonDesktop
        const canDownload = typeof desktop?.downloadUpdate === 'function'
        const version = app.version || ''
        prepareDownloadState(version)
        notification.info({
          key: 'dragon-app-update',
          message: t('发现客户端新版本 {{version}}', {
            version,
          }),
          description: (
            <div>
              <ReleaseNoteList notes={notes} />
              {canDownload ? (
                <DesktopUpdateDownloadContent />
              ) : (
                <div>{t('当前为便携版，可下载更新包到「下载」目录，解压替换原目录即可。')}</div>
              )}
            </div>
          ),
          duration: 0,
        })
        return
      }
      if (app.status === 'downloaded') {
        if (app.permissionRequired) {
          showNotesNotice()
          message.warning(t('新版本已下载，请允许安装未知应用后再次点击检查更新'))
          return
        }
        return
      }
      if (app.status === 'installed') {
        showNotesNotice()
        message.success(t('新版本已下载并打开安装界面'))
        return
      }
      if (app.status === 'error') {
        message.warning(
          t('检查更新失败：{{error}}', { error: app.error || t('未知错误') }),
        )
      }
    }

    const finishUnified = (result: DragonUpdatesResult, manual: boolean) => {
      checkingRef.current = false
      message.destroy(CHECK_MESSAGE_KEY)
      const app = result?.app
      const ui = result?.ui
      if (ui === 'updated') {
        const flash: UpdateFlash = {
          uiUpdated: true,
          manual,
          app:
            app && app.status !== 'latest' && app.status !== 'busy' ? app : null,
        }
        try {
          sessionStorage.setItem(UPDATE_FLASH_KEY, JSON.stringify(flash))
        } catch {
          /* 忽略 */
        }
        window.location.reload()
        return
      }
      if (app) {
        void presentAppResult(app)
      } else if (manual) {
        message.warning(t('检查更新失败，请确认服务器可访问'))
      }
      if (ui === 'error' && app?.status !== 'error') {
        message.warning(t('界面更新检查失败，请确认服务器可访问'))
      } else if (manual && app?.status === 'latest' && ui === 'latest') {
        message.success(t('已是最新版本'))
      } else if (
        manual &&
        app?.status === 'available' &&
        ui === 'latest'
      ) {
        // 已显示新版本提示，不再额外提示“已是最新”
      }
    }

    const handleProgress = (info: DragonUpdateProgress) => {
      const percent = Math.max(0, Math.min(100, Math.round(info?.percent || 0)))
      if (downloadState.status === 'downloading') {
        setDownloadState({ percent })
      }
      if (!checkingRef.current) return
      message.loading({
        content: t('正在下载客户端更新 {{percent}}%', { percent }),
        key: CHECK_MESSAGE_KEY,
        duration: 0,
      })
    }

    const handleUiUpdate = (status: string, manual: boolean) => {
      checkingRef.current = false
      message.destroy(CHECK_MESSAGE_KEY)
      if (status === 'updated') {
        try {
          sessionStorage.setItem(UI_FLASH_KEY, '1')
        } catch {
          /* 忽略 */
        }
        window.location.reload()
        return
      }
      if (!manual) return
      if (status === 'latest') {
        message.success(t('界面已是最新'))
      } else if (status === 'error') {
        message.warning(t('检查更新失败，请确认服务器可访问'))
      }
    }

    const startManualCheck = () => {
      if (checkingRef.current) return
      const desktop = window.dragonDesktop
      const android = window.DragonAndroid
      if (typeof desktop?.checkUpdates === 'function') {
        checkingRef.current = true
        message.loading({
          content: t('正在检查更新…'),
          key: CHECK_MESSAGE_KEY,
          duration: 0,
        })
        desktop.checkUpdates(true)
        return
      }
      if (typeof android?.checkUpdates === 'function') {
        checkingRef.current = true
        message.loading({
          content: t('正在检查更新…'),
          key: CHECK_MESSAGE_KEY,
          duration: 0,
        })
        android.checkUpdates(true)
        return
      }
      if (typeof desktop?.checkUiUpdate === 'function') {
        checkingRef.current = true
        desktop.checkUiUpdate(true)
      } else if (typeof android?.checkUiUpdate === 'function') {
        checkingRef.current = true
        android.checkUiUpdate(true)
      }
    }

    window.__dragonUiUpdateResult = handleUiUpdate
    const handlePercent = (percent: number) => {
      handleProgress({ stage: 'download', percent })
    }
    if (isAndroidDevice()) {
      window.__dragonUpdateProgress = handlePercent
      window.__dragonUpdateResult = (raw: string, manual: boolean) => {
        try {
          const parsed =
            typeof raw === 'string' ? (JSON.parse(raw) as DragonUpdatesResult) : raw
          finishUnified(parsed, Boolean(manual))
        } catch {
          checkingRef.current = false
          message.destroy(CHECK_MESSAGE_KEY)
          if (manual) {
            message.warning(t('检查更新失败，请确认服务器可访问'))
          }
        }
      }
    } else {
      const desktop = window.dragonDesktop
      desktop?.onUpdateResult?.((result) =>
        finishUnified(result, Boolean(result?.manual)),
      )
      desktop?.onUpdateProgress?.(handleProgress)
      desktop?.onUiUpdateResult?.((status, manual) => handleUiUpdate(status, manual))
    }

    // 刷新后补显“界面已更新”和同时检查出的客户端结果。
    try {
      const raw = sessionStorage.getItem(UPDATE_FLASH_KEY)
      if (raw) {
        sessionStorage.removeItem(UPDATE_FLASH_KEY)
        const flash = JSON.parse(raw) as UpdateFlash
        if (flash.uiUpdated) message.success(t('界面已更新'))
        if (flash.app) void presentAppResult(flash.app)
      } else if (sessionStorage.getItem(UI_FLASH_KEY)) {
        sessionStorage.removeItem(UI_FLASH_KEY)
        message.success(t('已更新到最新界面'))
      }
    } catch {
      /* sessionStorage 不可用时忽略 */
    }

    const handleClientUpdate = (event: Event) => {
      const detail = (event as CustomEvent<ClientUpdateDetail>).detail
      if (!detail || !detail.update_kind) return
      const desktop = window.dragonDesktop
      const android = isAndroidDevice() ? window.DragonAndroid : undefined
      const platform = android ? 'android' : desktop ? 'desktop' : ''
      if (detail.update_kind === 'ui') {
        // 界面热更新：收到通知后直接自动更新并刷新界面。
        if (platform === 'android') {
          if (typeof android?.checkUiUpdate === 'function') android.checkUiUpdate(false)
        } else if (platform === 'desktop') {
          if (typeof desktop?.checkUiUpdate === 'function') desktop.checkUiUpdate(false)
        }
        return
      }
      if (!platform || detail.update_kind !== platform) return
      const dedupeKey = `${detail.update_kind}:${detail.version || ''}:${detail.built_at || 0}`
      if (handledUpdatesRef.current.has(dedupeKey)) return
      handledUpdatesRef.current.add(dedupeKey)
      const notes = normalizeNotes(detail.notes)
      const version = detail.version || ''
      modal.confirm({
        title: t('发现客户端新版本 {{version}}', { version }),
        content: (
          <div>
            <ReleaseNoteList notes={notes} />
            <div>{t('是否立即更新到新版本？')}</div>
          </div>
        ),
        okText: t('立即更新'),
        cancelText: t('稍后'),
        onOk: () => {
          if (platform === 'android') {
            if (typeof android?.checkUpdates === 'function') android.checkUpdates(true)
            return
          }
          if (typeof desktop?.downloadUpdate === 'function') {
            prepareDownloadState(version)
            notification.info({
              key: 'dragon-app-update',
              message: t('发现客户端新版本 {{version}}', { version }),
              description: (
                <div>
                  <ReleaseNoteList notes={notes} />
                  <DesktopUpdateDownloadContent autoStart />
                </div>
              ),
              duration: 0,
            })
          } else if (typeof desktop?.checkUpdates === 'function') {
            desktop.checkUpdates(true)
          }
        },
      })
    }

    window.addEventListener('dragon:client-update', handleClientUpdate)
    window.addEventListener(CHECK_EVENT, startManualCheck)
    const timer = window.setTimeout(() => {
      if (isAndroidDevice()) {
        window.DragonAndroid?.checkUiUpdate?.(false)
      } else {
        window.dragonDesktop?.checkUiUpdate?.(false)
      }
    }, 1200)

    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('dragon:client-update', handleClientUpdate)
      window.removeEventListener(CHECK_EVENT, startManualCheck)
      checkingRef.current = false
      if (window.__dragonUiUpdateResult === handleUiUpdate) {
        delete window.__dragonUiUpdateResult
      }
      if (isAndroidDevice()) {
        if (window.__dragonUpdateProgress === handlePercent) {
          delete window.__dragonUpdateProgress
        }
        if (window.__dragonUpdateResult) {
          delete window.__dragonUpdateResult
        }
      } else {
        const desktop = window.dragonDesktop
        desktop?.offUpdateResult?.()
        desktop?.offUpdateProgress?.()
        desktop?.offUiUpdateResult?.()
      }
    }
  }, [message, notification, t])

  return null
}
