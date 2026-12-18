import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import { App as AntdApp, Select } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_OPTIONS,
  getKeepAliveState,
  keepAliveTimeoutLabel,
  onAndroidResume,
  onKeepAliveChanged,
  requestAndroidIgnoreBatteryOptimizations,
  requestAndroidNotificationPermission,
  startAndroidKeepAlive,
  stopAndroidKeepAlive,
  type KeepAliveState,
} from '../../api/androidKeepAlive'

/**
 * 订阅 Android 后台保活状态，并提供「关闭 / 选择时长」统一切换逻辑。
 * enabled 为 false 时暂停订阅，避免多个面板同时弹出重复提示。
 */
export function useAndroidKeepAlive(enabled: boolean) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [keepAlive, setKeepAlive] = useState<KeepAliveState>(() => getKeepAliveState())

  const refresh = useCallback(() => {
    setKeepAlive(getKeepAliveState())
  }, [])

  useEffect(() => {
    if (!enabled) return
    refresh()
    const offResume = onAndroidResume(refresh)
    const offChanged = onKeepAliveChanged((reason) => {
      const latest = getKeepAliveState()
      setKeepAlive(latest)
      if (reason === 'idle') {
        message.info(
          t('约 {{duration}}无远程访问，后台保活已自动结束', {
            duration: t(keepAliveTimeoutLabel(latest.idleTimeoutMs)),
          }),
        )
      }
      // 服务停止是异步的，稍后再读一次状态拿到 running=false。
      window.setTimeout(refresh, 400)
    })
    return () => {
      offResume()
      offChanged()
    }
  }, [enabled, refresh, message, t])

  const apply = useCallback(
    (timeoutMs: number) => {
      if (timeoutMs <= 0) {
        stopAndroidKeepAlive()
        setKeepAlive((previous) => ({ ...previous, running: false }))
        message.info(t('已关闭后台保活'))
      } else {
        const state = getKeepAliveState()
        if (!state.notificationGranted) requestAndroidNotificationPermission()
        const ok = startAndroidKeepAlive(timeoutMs)
        if (!ok) {
          message.error(t('启动后台保活失败，请稍后重试'))
          return
        }
        // 未加入电池优化白名单时息屏会被系统限制网络，开启保活时顺手拉起系统授权页。
        if (!state.batteryIgnored) requestAndroidIgnoreBatteryOptimizations()
        setKeepAlive({ ...state, running: true, idleTimeoutMs: timeoutMs })
        message.success(
          t('已开启后台保活（{{duration}}）', {
            duration: t(keepAliveTimeoutLabel(timeoutMs)),
          }),
        )
      }
      window.setTimeout(() => {
        const latest = getKeepAliveState()
        setKeepAlive(latest)
        if (timeoutMs > 0 && !latest.running) {
          message.error(t('后台保活启动失败，请检查系统限制后重试'))
        }
      }, 500)
    },
    [message, t],
  )

  return { keepAlive, refresh, apply }
}

/** 后台保活下拉选择：关闭 / 10 分钟 / 30 分钟 / 2 小时 / 6 小时 / 1 天。 */
export function KeepAliveSelect({
  state,
  onChange,
  size = 'middle',
  style,
  getPopupContainer,
}: {
  state: KeepAliveState
  onChange: (timeoutMs: number) => void
  size?: 'small' | 'middle'
  style?: CSSProperties
  /** 放在弹出层内时建议挂载到父节点，避免点击选项被外层 Popover 判定为外部点击。 */
  getPopupContainer?: (triggerNode: HTMLElement) => HTMLElement
}) {
  const { t } = useTranslation()
  const options = [
    { value: 0, label: t('关闭') },
    ...KEEP_ALIVE_TIMEOUT_OPTIONS.map((option) => ({
      value: option.value,
      label: t(option.label),
    })),
  ]
  if (state.running && !options.some((option) => option.value === state.idleTimeoutMs)) {
    options.push({
      value: state.idleTimeoutMs,
      label: t(keepAliveTimeoutLabel(state.idleTimeoutMs)),
    })
  }
  const value = state.running ? state.idleTimeoutMs : 0
  return (
    <Select
      size={size}
      value={value}
      options={options}
      style={style}
      aria-label={t('后台保活')}
      getPopupContainer={getPopupContainer}
      onChange={(next) => onChange(Number(next))}
    />
  )
}

export { DEFAULT_KEEP_ALIVE_TIMEOUT_MS }
