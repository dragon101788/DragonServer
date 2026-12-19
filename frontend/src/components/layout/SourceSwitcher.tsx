import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { App as AntdApp } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  Check,
  Cloud,
  Globe,
  HardDrive,
  Laptop,
  Monitor,
  RefreshCw,
  Settings2,
  Smartphone,
} from 'lucide-react'
import {
  isAndroidDevice,
  isDesktopLocalDevice,
  isDevicePath,
  isLocalDevice,
} from '../../api/device'
import {
  isAndroidKeepAliveSupported,
  keepAliveTimeoutLabel,
  requestAndroidIgnoreBatteryOptimizations,
} from '../../api/androidKeepAlive'
import { KeepAliveSelect, useAndroidKeepAlive } from '../settings/KeepAliveSelect'
import type { P2PDevice } from '../../api/p2p'
import {
  buildRemotePath,
  isRemotePath,
  loadRemotePeers,
  parseRemotePath,
} from '../../api/remote'
import { p2pClient } from '../../p2p/client'
import { useAuthStore } from '../../stores/auth'
import { useFilesStore } from '../../stores/files'

interface SourceSwitcherProps {
  currentPath: string
  /** 面板是否展开；展开时刷新远程设备在线状态。 */
  active: boolean
  onPick: (path: string) => void
  onOpenSettings?: () => void
}

function platformIcon(platform: string): ReactNode {
  if (platform === 'android') return <Smartphone size={16} />
  if (platform === 'desktop') return <Laptop size={16} />
  if (platform === 'web') return <Globe size={16} />
  return <Monitor size={16} />
}

/** 只共享了一个目录时直接进入该目录，减少一层点击。 */
function deviceTargetPath(device: P2PDevice): string {
  const accesses = device.access || []
  if (accesses.length === 1) return buildRemotePath(device.id, accesses[0].id)
  return buildRemotePath(device.id)
}

function deviceSummary(
  device: P2PDevice,
  labels: { offline: string; readonly: string; readwrite: string; noAccess: string },
): string {
  if (!device.online) return labels.offline
  const accesses = device.access || []
  if (accesses.length === 0) return labels.noAccess
  if (accesses.some((item) => item.access === 'readwrite')) return labels.readwrite
  return labels.readonly
}

/**
 * 左上角来源切换面板：云盘 / 本机存储 / 远程设备，一步直达其他设备的共享目录。
 */
export function SourceSwitcher({
  currentPath,
  active,
  onPick,
  onOpenSettings,
}: SourceSwitcherProps) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const loggedIn = useAuthStore((state) => Boolean(state.token))
  const [peers, setPeers] = useState<P2PDevice[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selfId, setSelfId] = useState(() => p2pClient.getMe()?.id || '')
  const [transports, setTransports] = useState<Record<string, 'p2p' | 'relay'>>({})
  const [upgrading, setUpgrading] = useState<Record<string, boolean>>({})

  const upgradeToP2P = useCallback(
    async (peerId: string) => {
      if (upgrading[peerId]) return
      setUpgrading((prev) => ({ ...prev, [peerId]: true }))
      try {
        const kind = await p2pClient.retryP2P(peerId)
        setTransports((prev) => ({ ...prev, [peerId]: kind === 'p2p' ? 'p2p' : 'relay' }))
        if (kind === 'p2p') message.success(t('已切换为 P2P 直连'))
        else message.warning(t('仍未连上 P2P 直连，继续使用主服务器中继'))
      } finally {
        setUpgrading((prev) => {
          const next = { ...prev }
          delete next[peerId]
          return next
        })
      }
    },
    [message, t, upgrading],
  )
  const androidKeepAlive = isAndroidDevice() && isAndroidKeepAliveSupported()
  const { keepAlive, apply: applyKeepAlive } = useAndroidKeepAlive(androidKeepAlive && active)

  useEffect(
    () =>
      p2pClient.subscribe(() => {
        const next = p2pClient.getMe()?.id || ''
        setSelfId((previous) => (previous === next ? previous : next))
      }),
    [],
  )

  const refresh = useCallback(async (silent = false) => {
    if (!loggedIn) {
      setPeers([])
      setError('')
      return
    }
    if (!silent) setLoading(true)
    const startedAt = Date.now()
    try {
      const devices = await loadRemotePeers(true)
      setPeers(devices)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!silent) {
        // 请求很快返回时也让刷新图标至少转一圈半，避免一闪而过。
        const elapsed = Date.now() - startedAt
        if (elapsed < 650) {
          await new Promise((resolve) => window.setTimeout(resolve, 650 - elapsed))
        }
        setLoading(false)
      }
    }
  }, [loggedIn])

  useEffect(() => {
    if (!active) return
    void refresh()
    // 面板保持打开时定时刷新在线状态，手机重新上线后立即能看到。
    const timer = window.setInterval(() => {
      void refresh(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [active, refresh])

  const remoteDevices = useMemo(() => {
    return peers
      .filter(
        (device) =>
          device.id !== selfId
          && ((device.access?.length ?? 0) > 0 || Boolean(device.is_own)),
      )
      .sort(
        (a, b) =>
          Number(Boolean(b.online)) - Number(Boolean(a.online))
          || Number(Boolean(b.is_own)) - Number(Boolean(a.is_own))
          || a.name.localeCompare(b.name, 'zh-CN'),
      )
  }, [peers, selfId])

  const deviceMode = isDevicePath(currentPath)
  const remoteMode = isRemotePath(currentPath)
  const cloudActive = !deviceMode && !remoteMode
  const remoteParsed = remoteMode ? parseRemotePath(currentPath) : null
  const desktopLocal = isDesktopLocalDevice()
  const localLabel = desktopLocal ? t('此电脑') : t('本机存储')

  // 打开面板时为每个在线设备探测通道，显示 P2P 直连还是主服务器中继。
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const online = remoteDevices.filter((device) => device.online)
    if (!online.length) return
    const known: Record<string, 'p2p' | 'relay'> = {}
    for (const device of online) {
      const current = p2pClient.getTransport(device.id)
      if (current) known[device.id] = current
    }
    if (Object.keys(known).length) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTransports((prev) => ({ ...prev, ...known }))
    }
    for (const device of online) {
      if (known[device.id]) continue
      void p2pClient.probeTransport(device.id).then((kind) => {
        if (!cancelled && kind) {
          setTransports((prev) => ({ ...prev, [device.id]: kind }))
        }
      })
    }
    return () => {
      cancelled = true
    }
  }, [active, remoteDevices])

  return (
    <div className="dragon-source-panel">
      <div className="dragon-source-title">{t('位置')}</div>
      <button
        type="button"
        className={`dragon-source-row${cloudActive ? ' active' : ''}`}
        onClick={() => onPick(loggedIn ? useFilesStore.getState().lastCloudPath : '/')}
      >
        <span className="dragon-source-row-icon">
          <Cloud size={16} />
        </span>
        <span className="dragon-source-row-text">
          <span className="dragon-source-row-label">
            {loggedIn ? t('云盘') : t('登录云盘')}
          </span>
          {loggedIn && <span className="dragon-source-row-sub">{t('我的文件')}</span>}
        </span>
        {cloudActive && <Check size={15} className="dragon-source-check" />}
      </button>

      {isLocalDevice() && (
        <button
          type="button"
          className={`dragon-source-row${deviceMode ? ' active' : ''}`}
          onClick={() => onPick(useFilesStore.getState().lastDevicePath)}
        >
          <span className="dragon-source-row-icon">
            {desktopLocal ? <HardDrive size={16} /> : <Smartphone size={16} />}
          </span>
          <span className="dragon-source-row-text">
            <span className="dragon-source-row-label">{localLabel}</span>
          </span>
          {deviceMode && <Check size={15} className="dragon-source-check" />}
        </button>
      )}

      {loggedIn && (
        <>
          <div className="dragon-source-head">
            <span className="dragon-source-title">{t('远程设备')}</span>
            <button
              type="button"
              className={`dragon-source-refresh${loading ? ' refreshing' : ''}`}
              aria-label={t('刷新')}
              title={t('刷新')}
              disabled={loading}
              onClick={() => {
                void refresh()
              }}
            >
              <RefreshCw size={13} className={loading ? 'spinning' : undefined} />
            </button>
          </div>
          {remoteDevices.length === 0 ? (
            <div className="dragon-source-empty">
              {loading ? t('加载中…') : error || t('暂无可访问的设备')}
            </div>
          ) : (
            <div className={`dragon-source-list${loading ? ' refreshing' : ''}`}>
              {remoteDevices.map((device) => {
                const online = Boolean(device.online)
                const isCurrent = remoteMode && remoteParsed?.deviceId === device.id
                const fallbackName =
                  device.platform === 'android'
                    ? t('我的手机')
                    : device.platform === 'desktop'
                      ? t('我的电脑')
                      : t('未知设备')
                const name = device.name?.trim() || fallbackName
                const label = device.is_own === false
                  ? `${name} · ${device.username}`
                  : name
                return (
                  <button
                    key={device.id}
                    type="button"
                    className={`dragon-source-row${isCurrent ? ' active' : ''}${online ? '' : ' offline'}`}
                    disabled={!online}
                    title={label}
                    onClick={() => onPick(deviceTargetPath(device))}
                  >
                    <span className="dragon-source-row-icon">
                      {platformIcon(device.platform)}
                    </span>
                    <span className="dragon-source-row-text">
                      <span className="dragon-source-row-label">
                        <span className="dragon-source-row-name">{label}</span>
                        {online && transports[device.id] && (
                          transports[device.id] === 'p2p' ? (
                            <span className="dragon-source-transport p2p">P2P</span>
                          ) : !p2pClient.canUseP2P() ? (
                            <span className="dragon-source-transport relay">{t('中继')}</span>
                          ) : (
                            <span
                              className={`dragon-source-transport relay clickable${upgrading[device.id] ? ' upgrading' : ''}`}
                              role="button"
                              tabIndex={0}
                              title={t('重试 P2P 直连')}
                              onClick={(event) => {
                                event.stopPropagation()
                                void upgradeToP2P(device.id)
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  void upgradeToP2P(device.id)
                                }
                              }}
                            >
                              {upgrading[device.id] ? t('重试中…') : `${t('中继')} · ${t('重试')}`}
                            </span>
                          )
                        )}
                      </span>
                      <span className="dragon-source-row-sub">
                        {deviceSummary(device, {
                          offline: t('离线'),
                          readonly: t('只读'),
                          readwrite: t('可读写'),
                          noAccess: t('暂未共享目录（可用于 AI 绑定）'),
                        })}
                      </span>
                    </span>
                    <span
                      className={`dragon-source-status${online ? ' online' : ''}`}
                      aria-hidden
                    />
                    {isCurrent && <Check size={15} className="dragon-source-check" />}
                  </button>
                )
              })}
            </div>
          )}
        </>
      )}

      {androidKeepAlive && (
        <>
          <div className="dragon-source-sep" />
          <div className="dragon-source-keepalive">
            <div className="dragon-source-keepalive-head">
              <span className="dragon-source-title">{t('后台保活')}</span>
              <span
                className={`dragon-source-keepalive-state${keepAlive.running ? ' running' : ''}`}
              >
                {keepAlive.running ? t('运行中') : t('未开启')}
              </span>
            </div>
            <KeepAliveSelect
              state={keepAlive}
              onChange={applyKeepAlive}
              size="small"
              style={{ width: '100%' }}
              getPopupContainer={(node) => node.parentElement || document.body}
            />
            <div className="dragon-source-keepalive-sub">
              {keepAlive.running
                ? t('约 {{duration}}无远程访问后自动结束', {
                    duration: t(keepAliveTimeoutLabel(keepAlive.idleTimeoutMs)),
                  })
                : t('选择时间后在后台或息屏时保持设备互联在线')}
            </div>
            {keepAlive.running && !keepAlive.batteryIgnored && (
              <div className="dragon-source-keepalive-warn">
                <span>{t('未加入电池优化白名单，息屏后可能掉线')}</span>
                <button
                  type="button"
                  onClick={requestAndroidIgnoreBatteryOptimizations}
                >
                  {t('去设置')}
                </button>
              </div>
            )}
            {keepAlive.running && (!keepAlive.wakeLockHeld || !keepAlive.wifiLockHeld) && (
              <div className="dragon-source-keepalive-warn">
                <span>{t('后台唤醒锁未生效，息屏后可能掉线')}</span>
              </div>
            )}
          </div>
        </>
      )}

      {onOpenSettings && (
        <>
          <div className="dragon-source-sep" />
          <button
            type="button"
            className="dragon-source-row dragon-source-manage"
            onClick={onOpenSettings}
          >
            <span className="dragon-source-row-icon">
              <Settings2 size={16} />
            </span>
            <span className="dragon-source-row-text">
              <span className="dragon-source-row-label">{t('设备互联设置')}</span>
            </span>
          </button>
        </>
      )}
    </div>
  )
}
