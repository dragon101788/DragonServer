import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { App as AntdApp, Button } from 'antd'
import { isAndroidDevice } from '../api/device'

/**
 * 客户端（安卓 / DragonClient）界面热更新提示。
 * 启动后静默检查一次；发现更新时提示用户重启界面，不打断当前操作。
 */
export default function UiUpdateNotifier() {
  const { t } = useTranslation()
  const { notification, message } = AntdApp.useApp()

  useEffect(() => {
    const handler = (status: string, manual: boolean) => {
      if (status === 'updated') {
        notification.info({
          key: 'dragon-ui-update',
          message: t('界面已更新'),
          description: t('重启后使用新界面，当前操作不受影响。'),
          duration: 0,
          btn: (
            <Button size="small" type="primary" onClick={() => window.location.reload()}>
              {t('立即更新')}
            </Button>
          ),
        })
      } else if (manual && status === 'latest') {
        message.success(t('界面已是最新'))
      } else if (manual && status === 'error') {
        message.warning(t('检查更新失败，请确认服务器可访问'))
      }
    }
    window.__dragonUiUpdateResult = handler
    if (isAndroidDevice()) {
      const timer = window.setTimeout(() => window.DragonAndroid?.checkUiUpdate?.(false), 1200)
      return () => {
        window.clearTimeout(timer)
        if (window.__dragonUiUpdateResult === handler) {
          delete window.__dragonUiUpdateResult
        }
      }
    }

    const desktop = window.dragonDesktop
    if (!desktop?.onUiUpdateResult) {
      return () => {
        if (window.__dragonUiUpdateResult === handler) {
          delete window.__dragonUiUpdateResult
        }
      }
    }
    desktop.onUiUpdateResult(handler)
    const timer = window.setTimeout(() => desktop.checkUiUpdate?.(false), 1200)
    return () => {
      window.clearTimeout(timer)
      desktop.offUiUpdateResult?.()
      if (window.__dragonUiUpdateResult === handler) {
        delete window.__dragonUiUpdateResult
      }
    }
  }, [message, notification, t])

  return null
}
