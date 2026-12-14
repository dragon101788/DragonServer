import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button } from 'antd'
import { isAndroidDevice } from '../api/device'
import type {
  DragonAppUpdateResult,
  DragonUpdateProgress,
  DragonUpdatesResult,
} from '../types/desktop'

const UPDATE_FLASH_KEY = 'dragon.updateFlash'
const UI_FLASH_KEY = 'dragon.uiUpdateFlash'
const CHECK_EVENT = 'dragon:check-updates'
const CHECK_MESSAGE_KEY = 'dragon-update-check'

interface UpdateFlash {
  uiUpdated?: boolean
  app?: DragonAppUpdateResult | null
  manual?: boolean
}

/**
 * 客户端（安卓 / DragonClient）更新提示。
 * - 启动后静默检查一次界面热更新；发现更新立即安装并刷新。
 * - 菜单「检查更新」触发统一检查：客户端本体 release + 前端界面热更新。
 */
export default function UiUpdateNotifier() {
  const { t } = useTranslation()
  const { notification, message } = AntdApp.useApp()
  const checkingRef = useRef(false)

  useEffect(() => {
    const presentAppResult = (app: DragonAppUpdateResult) => {
      if (app.status === 'busy') {
        message.info(t('正在检查更新…'))
        return
      }
      if (app.status === 'downloaded') {
        if (app.permissionRequired) {
          message.warning(t('新版本已下载，请允许安装未知应用后再次点击检查更新'))
          return
        }
        const desktop = window.dragonDesktop
        const canRestart = typeof desktop?.restartAndUpdate === 'function'
        notification.info({
          key: 'dragon-app-update',
          message: t('客户端新版本已下载'),
          description: t('版本 {{version}}，退出后自动更新，下次启动生效。', {
            version: app.version || '',
          }),
          duration: 0,
          btn: canRestart ? (
            <Button
              size="small"
              type="primary"
              onClick={async () => {
                try {
                  const result = await desktop?.restartAndUpdate?.()
                  if (result && !result.ok) {
                    message.error(result.error || t('重启更新失败'))
                  }
                } catch (error) {
                  message.error(
                    error instanceof Error ? error.message : t('重启更新失败'),
                  )
                }
              }}
            >
              {t('立即重启更新')}
            </Button>
          ) : undefined,
        })
        return
      }
      if (app.status === 'installed') {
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
        presentAppResult(app)
      } else if (manual) {
        message.warning(t('检查更新失败，请确认服务器可访问'))
      }
      if (ui === 'error' && app?.status !== 'error') {
        message.warning(t('界面更新检查失败，请确认服务器可访问'))
      } else if (manual && app?.status === 'latest' && ui === 'latest') {
        message.success(t('已是最新版本'))
      }
    }

    const handleProgress = (info: DragonUpdateProgress) => {
      if (!checkingRef.current) return
      const percent = Math.max(0, Math.min(100, Math.round(info?.percent || 0)))
      const content =
        info?.stage === 'verify'
          ? t('正在校验更新包…')
          : t('正在下载客户端更新 {{percent}}%', { percent })
      message.loading({ content, key: CHECK_MESSAGE_KEY, duration: 0 })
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
        if (flash.app) presentAppResult(flash.app)
      } else if (sessionStorage.getItem(UI_FLASH_KEY)) {
        sessionStorage.removeItem(UI_FLASH_KEY)
        message.success(t('已更新到最新界面'))
      }
    } catch {
      /* sessionStorage 不可用时忽略 */
    }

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
