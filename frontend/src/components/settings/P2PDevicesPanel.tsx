import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Empty,
  Input,
  List,
  Modal,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
} from 'antd'
import { useTranslation } from 'react-i18next'
import {
  cleanupP2PDevices,
  createP2PGrant,
  deleteP2PGrant,
  listP2PAudit,
  listP2PDevices,
  listP2PGrants,
  listP2PPeers,
  updateP2PDevice,
  type P2PAuditEvent,
  type P2PDevice,
  type P2PGrant,
  type P2PShare,
} from '../../api/p2p'
import {
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  isAndroidKeepAliveSupported,
  keepAliveTimeoutLabel,
  onAndroidResume,
  openAndroidAppDetailsSettings,
  openAndroidNotificationSettings,
  requestAndroidIgnoreBatteryOptimizations,
  requestAndroidNotificationPermission,
} from '../../api/androidKeepAlive'
import { KeepAliveSelect, useAndroidKeepAlive } from './KeepAliveSelect'
import { p2pClient, type P2PState } from '../../p2p/client'
import { buildRemotePath, invalidateRemotePeers } from '../../api/remote'
import {
  clearStorageAccessCache,
  hasStorageAccess,
  isAndroidDevice,
  requestStorageAccess,
} from '../../api/device'
import { providerPlatform } from '../../p2p/provider'
import {
  MAX_UPLOAD_CONCURRENCY,
  getP2PRateLimitKB,
  getUploadConcurrency,
  setP2PRateLimitKB,
  setUploadConcurrency,
} from '../../p2p/transferControl'
import LocalDirectoryPickerModal from './LocalDirectoryPickerModal'
import i18n from '../../i18n'

const PLATFORM_LABELS: Record<string, string> = {
  desktop: 'Windows 电脑',
  android: 'Android 手机',
  web: '浏览器',
  other: '其他设备',
}

function platformLabel(platform: string): string {
  const label = PLATFORM_LABELS[platform]
  return label ? i18n.t(label) : platform
}

function formatTime(ts: number): string {
  if (!ts) return ''
  try {
    return new Date(ts * 1000).toLocaleString()
  } catch {
    return ''
  }
}

export default function P2PDevicesPanel({
  active,
  onOpenPath,
}: {
  active: boolean
  /** 关闭设置并直接打开远程设备目录。 */
  onOpenPath?: (path: string) => void
}) {
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const [p2pState, setP2pState] = useState<P2PState>(() => p2pClient.getState())
  const [me, setMe] = useState<P2PDevice | null>(() => p2pClient.getMe())
  const [devices, setDevices] = useState<P2PDevice[]>([])
  const [peers, setPeers] = useState<P2PDevice[]>([])
  const [audit, setAudit] = useState<P2PAuditEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [grantDevice, setGrantDevice] = useState<P2PDevice | null>(null)
  const [grants, setGrants] = useState<P2PGrant[]>([])
  const [grantGrantee, setGrantGrantee] = useState('')
  const [grantShare, setGrantShare] = useState('')
  const [grantPrefix, setGrantPrefix] = useState('')
  const [grantAccess, setGrantAccess] = useState<'readonly' | 'readwrite'>('readonly')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [storageGranted, setStorageGranted] = useState(true)
  const androidKeepAlive = isAndroidDevice() && isAndroidKeepAliveSupported()
  const {
    keepAlive,
    refresh: refreshKeepAlive,
    apply: applyKeepAlive,
  } = useAndroidKeepAlive(androidKeepAlive && active)
  const [bgGuideOpen, setBgGuideOpen] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)
  const [transports, setTransports] = useState<Record<string, 'p2p' | 'relay'>>({})
  const [upgrading, setUpgrading] = useState<Record<string, boolean>>({})
  const [rateLimitKB, setRateLimitKBState] = useState(() => getP2PRateLimitKB())
  const [uploadConcurrency, setUploadConcurrencyState] = useState(() => getUploadConcurrency())
  const probedRef = useRef<Set<string>>(new Set())

  const providerKind = providerPlatform()
  const isAndroidProvider = providerKind === 'android'
  const canShare = providerKind !== ''
  const shares = me?.shares || []

  useEffect(() => p2pClient.subscribe(setP2pState), [])

  // 诊断弹窗打开时定时刷新原生保活状态与事件日志。
  useEffect(() => {
    if (!diagOpen) return
    refreshKeepAlive()
    const timer = window.setInterval(refreshKeepAlive, 1500)
    return () => window.clearInterval(timer)
  }, [diagOpen, refreshKeepAlive])

  const stopReasonLabel = (reason: string): string => {
    switch (reason) {
      case 'idle':
        return t('空闲超时自动结束')
      case 'task':
        return t('从最近任务划掉')
      case 'page':
        return t('页面已关闭')
      case 'activity':
        return t('Activity 销毁')
      case 'user':
        return t('手动关闭')
      case 'stopped':
        return t('进程被系统结束')
      default:
        return reason || t('暂无记录')
    }
  }

  const formatTickAge = (ts: number): string => {
    if (!ts) return t('暂无')
    const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
    if (seconds < 60) return t('{{count}} 秒前', { count: seconds })
    return t('{{count}} 分钟前', { count: Math.round(seconds / 60) })
  }

  const load = useCallback(async () => {
    try {
      if (p2pState.status !== 'online') {
        void p2pClient.start().catch(() => undefined)
      }
      const [currentMe, deviceData, peerData, auditData] = await Promise.all([
        p2pClient.refreshMe(),
        listP2PDevices(),
        listP2PPeers(),
        listP2PAudit(undefined, 20),
      ])
      setMe(currentMe)
      setDevices(deviceData.devices || [])
      setPeers(peerData.devices || [])
      setAudit(auditData.events || [])
      const meId = currentMe?.id || ''
      const onlineIds = Array.from(
        new Set(
          [...(deviceData.devices || []), ...(peerData.devices || [])]
            .filter((device) => device.online && device.id !== meId)
            .map((device) => device.id),
        ),
      )
      for (const id of onlineIds) {
        const known = p2pClient.getTransport(id)
        if (known) {
          setTransports((prev) => (prev[id] === known ? prev : { ...prev, [id]: known }))
          continue
        }
        if (probedRef.current.has(id)) continue
        probedRef.current.add(id)
        void p2pClient.probeTransport(id).then((kind) => {
          if (kind) setTransports((prev) => ({ ...prev, [id]: kind }))
          else probedRef.current.delete(id)
        })
      }
      if (isAndroidDevice()) {
        setStorageGranted(hasStorageAccess())
        if (isAndroidKeepAliveSupported()) refreshKeepAlive()
      }
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [p2pState.status, refreshKeepAlive])

  useEffect(() => {
    if (!active) return
    void load()
    const timer = window.setInterval(() => {
      void load()
    }, 6000)
    return () => window.clearInterval(timer)
  }, [active, load])

  // Android 从系统设置/权限弹窗返回时刷新存储权限与保活状态。
  useEffect(() => {
    if (!isAndroidDevice()) return
    const refresh = () => {
      clearStorageAccessCache()
      setStorageGranted(hasStorageAccess())
      refreshKeepAlive()
    }
    return onAndroidResume(refresh)
  }, [refreshKeepAlive])

  const updateCurrentDevice = async (patch: { allow_remote?: boolean; name?: string }) => {
    setBusy(true)
    try {
      const updated = await p2pClient.updateMe(patch)
      setMe(updated)
      invalidateRemotePeers()
      await load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveShare = async (nativePath: string, label?: string) => {
    if (shares.some((item) => item.path.toLowerCase() === nativePath.toLowerCase())) {
      message.info(t('该目录已在共享列表中'))
      return
    }
    setBusy(true)
    try {
      const next: { path: string; label?: string; access?: 'readonly' | 'readwrite' }[] = shares.map(
        (item) => ({
          path: item.path,
          label: item.label,
          access: item.access || 'readwrite',
        }),
      )
      next.push(
        label
          ? { path: nativePath, label, access: 'readwrite' }
          : { path: nativePath, access: 'readwrite' },
      )
      await p2pClient.setShares(next)
      await p2pClient.refreshMe()
      invalidateRemotePeers()
      await load()
      message.success(t('已添加共享目录'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addShare = async () => {
    if (isAndroidProvider) {
      clearStorageAccessCache()
      if (!hasStorageAccess()) {
        setStorageGranted(false)
        message.warning(t('请先授予「所有文件访问权限」，再添加共享文件夹'))
        requestStorageAccess()
        return
      }
      setStorageGranted(true)
      setPickerOpen(true)
      return
    }
    const fs = window.dragonDesktop?.localFs
    if (!fs) {
      message.warning(t('当前客户端不支持共享本机目录'))
      return
    }
    setBusy(true)
    let selected = ''
    try {
      selected = await fs.chooseDirectory()
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
      setBusy(false)
      return
    }
    setBusy(false)
    if (selected) await saveShare(selected)
  }

  const selectShareFolder = async (nativePath: string, label: string) => {
    setPickerOpen(false)
    await saveShare(nativePath, label)
  }

  const removeShare = async (shareId: string) => {
    const target = shares.find((item) => item.id === shareId)
    if (!target) return
    setBusy(true)
    try {
      const next = shares
        .filter((item) => item.id !== shareId)
        .map((item) => ({
          path: item.path,
          label: item.label,
          access: item.access || 'readwrite',
        }))
      await p2pClient.setShares(next)
      await p2pClient.refreshMe()
      invalidateRemotePeers()
      await load()
      message.success(t('已移除共享目录'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const changeShareAccess = async (share: P2PShare, access: 'readonly' | 'readwrite') => {
    if ((share.access || 'readwrite') === access) return
    setBusy(true)
    try {
      const next = shares.map((item) => ({
        path: item.path,
        label: item.label,
        access: item.id === share.id ? access : (item.access || 'readwrite'),
      }))
      await p2pClient.setShares(next)
      await p2pClient.refreshMe()
      invalidateRemotePeers()
      await load()
      message.success(access === 'readonly' ? t('已设为只读') : t('已设为可读写'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const cleanupOffline = () => {
    modal.confirm({
      title: t('清理离线设备？'),
      content: t(
        '将删除当前账号下离线、使用默认名称且没有共享目录或跨用户授权的重复设备，每个平台保留最近使用的一台。',
      ),
      okText: t('清理'),
      cancelText: t('取消'),
      onOk: async () => {
        setBusy(true)
        try {
          const result = await cleanupP2PDevices()
          message.success(
            result.removed > 0
              ? t('已清理 {{count}} 台离线设备', { count: result.removed })
              : t('没有需要清理的离线设备'),
          )
          await load()
        } catch (err) {
          message.error(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      },
    })
  }

  const toggleDeviceRemote = async (device: P2PDevice, value: boolean) => {
    if (device.id === me?.id) {
      await updateCurrentDevice({ allow_remote: value })
      return
    }
    setBusy(true)
    try {
      await updateP2PDevice(device.id, { allow_remote: value })
      invalidateRemotePeers()
      await load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const openGrants = async (device: P2PDevice) => {
    setGrantDevice(device)
    setGrantGrantee('')
    setGrantShare(device.shares?.[0]?.id || '')
    setGrantPrefix('')
    setGrantAccess('readonly')
    try {
      const data = await listP2PGrants(device.id)
      setGrants(data.grants || [])
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    }
  }

  const refreshGrants = async (device: P2PDevice) => {
    try {
      const data = await listP2PGrants(device.id)
      setGrants(data.grants || [])
    } catch {
      /* 忽略刷新失败 */
    }
  }

  const submitGrant = async () => {
    if (!grantDevice) return
    const grantee = grantGrantee.trim()
    if (!grantee) {
      message.warning(t('请输入被授权用户名'))
      return
    }
    if (!grantShare) {
      message.warning(t('请先选择要授权的共享目录'))
      return
    }
    setBusy(true)
    try {
      const share = (grantDevice.shares || []).find((item) => item.id === grantShare)
      const access = share?.access === 'readonly' ? 'readonly' : grantAccess
      await createP2PGrant(grantDevice.id, {
        grantee,
        share_id: grantShare,
        prefix: grantPrefix.trim(),
        access,
      })
      await refreshGrants(grantDevice)
      setGrantGrantee('')
      setGrantPrefix('')
      invalidateRemotePeers()
      message.success(t('已保存授权'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeGrant = async (grantId: string) => {
    if (!grantDevice) return
    setBusy(true)
    try {
      await deleteP2PGrant(grantId)
      await refreshGrants(grantDevice)
      invalidateRemotePeers()
      message.success(t('已撤销授权'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const statusTag = useMemo(() => {
    if (p2pState.status === 'online') return <Tag color="green">{t('已上线')}</Tag>
    if (p2pState.status === 'connecting') return <Tag color="blue">{t('连接中…')}</Tag>
    if (p2pState.status === 'error') return <Tag color="red">{t('连接失败')}</Tag>
    return <Tag>{t('离线')}</Tag>
  }, [p2pState.status, t])

  const retryP2P = async (peerId: string) => {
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
  }

  const transportTag = (device: P2PDevice) => {
    if (!device.online) return null
    const kind =
      device.id === me?.id
        ? p2pState.transport
        : transports[device.id] || p2pClient.getTransport(device.id)
    if (!kind) return null
    if (kind === 'relay') {
      return (
        <Space size={4}>
          <Tag style={{ marginInlineEnd: 0 }}>{t('主服务器中继')}</Tag>
          {device.id !== me?.id && p2pClient.canUseP2P() && (
            <Button
              size="small"
              type="link"
              style={{ padding: 0, height: 'auto' }}
              loading={Boolean(upgrading[device.id])}
              onClick={() => void retryP2P(device.id)}
            >
              {t('重试直连')}
            </Button>
          )}
        </Space>
      )
    }
    return <Tag color="cyan">{t('P2P 直连')}</Tag>
  }

  if (loading && !me) {
    return (
      <div className="ss-center">
        <Spin />
      </div>
    )
  }

  return (
    <div className="ss-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Typography.Title level={5} style={{ margin: 0 }}>
        {t('设备互联')}
      </Typography.Title>
      <Typography.Text type="secondary">
        {t('登录后本客户端会自动加入互联网络；同一账号的设备默认可互访，其他用户需要按目录授权后访问。')}
      </Typography.Text>

      {p2pState.status === 'error' && (
        <Alert type="error" showIcon message={p2pState.error || t('互联服务连接失败')} />
      )}
      {error && <Alert type="warning" showIcon message={error} />}

      <div className="ss-card" style={{ padding: 12, border: '1px solid var(--dragon-border, #e5e5e5)', borderRadius: 8 }}>
        <Space direction="vertical" style={{ width: '100%' }} size={6}>
          <Space wrap>
            <Typography.Text strong>{t('本机')}</Typography.Text>
            {statusTag}
            {p2pState.transport && (
              <Tag color={p2pState.transport === 'p2p' ? 'cyan' : 'default'}>
                {p2pState.transport === 'p2p' ? t('P2P 直连') : t('主服务器中继')}
              </Tag>
            )}
          </Space>
          <Typography.Text>
            {me?.name || p2pState.name || '—'} · {platformLabel(me?.platform || p2pState.platform)}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('设备 ID')}: {me?.id || p2pState.deviceId || '—'}
          </Typography.Text>
          <Space>
            <Switch
              checked={Boolean(me?.allow_remote)}
              loading={busy}
              onChange={(value) => void updateCurrentDevice({ allow_remote: value })}
            />
            <Typography.Text>{t('允许被其他设备访问')}</Typography.Text>
          </Space>
        </Space>
      </div>

      {isAndroidDevice() && isAndroidKeepAliveSupported() && (
        <div
          className="ss-card"
          style={{ padding: 12, border: '1px solid var(--dragon-border, #e5e5e5)', borderRadius: 8 }}
        >
          <Space direction="vertical" style={{ width: '100%' }} size={8}>
            <Space wrap>
              <Typography.Text strong>{t('后台保活')}</Typography.Text>
              {keepAlive.running ? <Tag color="green">{t('运行中')}</Tag> : <Tag>{t('未开启')}</Tag>}
              <Button size="small" type="link" onClick={() => setBgGuideOpen(true)}>
                {t('各品牌后台设置说明')}
              </Button>
              <Button
                size="small"
                type="link"
                onClick={() => {
                  refreshKeepAlive()
                  setDiagOpen(true)
                }}
              >
                {t('保活诊断')}
              </Button>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t('手动开启后，App 切到后台或息屏时仍保持设备互联在线；在所选时长内没有远程访问或传输后会自动结束。')}
            </Typography.Text>
            <Space wrap>
              <KeepAliveSelect state={keepAlive} onChange={applyKeepAlive} />
              <Typography.Text>{t('选择保活时长（关闭即停止保活）')}</Typography.Text>
            </Space>
            <Space wrap size={[8, 4]}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t('通知权限')}
              </Typography.Text>
              {keepAlive.notificationGranted ? (
                <Tag color="green">{t('已允许')}</Tag>
              ) : (
                <Tag color="orange">{t('未允许')}</Tag>
              )}
              {!keepAlive.notificationGranted && (
                <>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => requestAndroidNotificationPermission()}
                  >
                    {t('授权')}
                  </Button>
                  <Button size="small" type="link" onClick={() => openAndroidNotificationSettings()}>
                    {t('通知设置')}
                  </Button>
                </>
              )}
            </Space>
            <Space wrap size={[8, 4]}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t('电池优化')}
              </Typography.Text>
              {keepAlive.batteryIgnored ? (
                <Tag color="green">{t('已忽略')}</Tag>
              ) : (
                <Tag color="orange">{t('未加入白名单')}</Tag>
              )}
              {!keepAlive.batteryIgnored && (
                <Button
                  size="small"
                  type="link"
                  onClick={() => requestAndroidIgnoreBatteryOptimizations()}
                >
                  {t('去设置')}
                </Button>
              )}
            </Space>
            {!keepAlive.batteryIgnored && keepAlive.running && (
              <Alert
                type="warning"
                showIcon
                message={t('未加入电池优化白名单时，部分系统仍可能在息屏后限制网络。')}
              />
            )}
            {keepAlive.running && (!keepAlive.wakeLockHeld || !keepAlive.wifiLockHeld) && (
              <Alert
                type="warning"
                showIcon
                message={t('后台唤醒锁未生效，息屏后可能掉线。')}
              />
            )}
            {!keepAlive.running && shares.length > 0 && (
              <Alert
                type="info"
                showIcon
                message={t('当前共享了目录但未开启后台保活，锁屏或切到后台后其他设备会显示离线。')}
                action={
                  <Button
                    size="small"
                    type="primary"
                    onClick={() =>
                      applyKeepAlive(keepAlive.idleTimeoutMs || DEFAULT_KEEP_ALIVE_TIMEOUT_MS)
                    }
                  >
                    {t('开启保活')}
                  </Button>
                }
              />
            )}
            {!keepAlive.running && keepAlive.lastStopReason && (
              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                {t('上次停止原因')}: {stopReasonLabel(keepAlive.lastStopReason)}
                {keepAlive.lastTickAt > 0
                  ? ` · ${t('最近心跳')}: ${formatTickAge(keepAlive.lastTickAt)}`
                  : ''}
              </Typography.Text>
            )}
          </Space>
        </div>
      )}

      <div>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Typography.Text strong>{t('共享目录（被访问）')}</Typography.Text>
          {canShare && (
            <Button size="small" type="primary" loading={busy} onClick={() => void addShare()}>
              {isAndroidProvider ? t('选择共享文件夹') : t('添加共享文件夹')}
            </Button>
          )}
        </Space>
        {!canShare && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
            {t('当前平台仅作为访问方；共享本机目录需要在 Windows 或 Android 客户端中设置。')}
          </Typography.Paragraph>
        )}
        {isAndroidProvider && !storageGranted && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 6 }}
            message={t('共享手机目录需要「所有文件访问权限」')}
            action={
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  clearStorageAccessCache()
                  requestStorageAccess()
                }}
              >
                {t('去授权')}
              </Button>
            }
          />
        )}
        {canShare && shares.length === 0 && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
            {t('默认不暴露任何目录，请手动选择要共享的文件夹。')}
          </Typography.Paragraph>
        )}
        {isAndroidProvider && shares.length > 0 && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 6, fontSize: 12 }}>
            {t('被访问时请保持客户端在线；可在上方开启「后台保活」避免息屏或切后台断开。')}
          </Typography.Paragraph>
        )}
        <List
          size="small"
          dataSource={shares}
          locale={{ emptyText: null }}
          renderItem={(share) => (
            <List.Item
              actions={[
                <Select
                  key="access"
                  size="small"
                  style={{ width: 86 }}
                  value={share.access || 'readwrite'}
                  disabled={busy}
                  options={[
                    { value: 'readwrite', label: t('可读写') },
                    { value: 'readonly', label: t('只读') },
                  ]}
                  onChange={(value) =>
                    void changeShareAccess(share, value as 'readonly' | 'readwrite')
                  }
                />,
                <Button
                  key="remove"
                  size="small"
                  type="text"
                  danger
                  disabled={busy}
                  onClick={() => void removeShare(share.id)}
                >
                  {t('移除')}
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={share.label}
                description={<span style={{ wordBreak: 'break-all' }}>{share.path}</span>}
              />
            </List.Item>
          )}
        />
      </div>

      <Divider style={{ margin: '4px 0' }} />

      <div>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Typography.Text strong>{t('我的设备')}</Typography.Text>
          <Space size={6}>
            <Button
              size="small"
              onClick={cleanupOffline}
              disabled={busy || loading}
            >
              {t('清理离线设备')}
            </Button>
            <Button size="small" onClick={() => void load()} loading={loading}>
              {t('刷新')}
            </Button>
          </Space>
        </Space>
        <List
          size="small"
          dataSource={devices}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('暂无设备')} /> }}
          renderItem={(device) => (
            <List.Item
              actions={[
                <Button
                  key="grants"
                  size="small"
                  onClick={() => void openGrants(device)}
                  disabled={!device.shares?.length}
                >
                  {t('跨用户授权')}
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space wrap>
                    <span>{device.name?.trim() || platformLabel(device.platform)}</span>
                    {device.id === me?.id && <Tag color="blue">{t('本机')}</Tag>}
                    {device.online ? <Tag color="green">{t('在线')}</Tag> : <Tag>{t('离线')}</Tag>}
                    <Tag>{platformLabel(device.platform)}</Tag>
                    {transportTag(device)}
                  </Space>
                }
                description={`${t('共享目录')}: ${device.shares?.length ?? 0} · ${t('允许被访问')}: ${
                  device.allow_remote ? t('开启') : t('关闭')
                }`}
              />
              <Switch
                size="small"
                checked={Boolean(device.allow_remote)}
                disabled={busy}
                onChange={(value) => void toggleDeviceRemote(device, value)}
              />
            </List.Item>
          )}
        />
      </div>

      <Divider style={{ margin: '4px 0' }} />

      <div>
        <Typography.Text strong>{t('可访问的设备')}</Typography.Text>
        <List
          size="small"
          dataSource={peers}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={t('暂无可访问的设备（先在被访问设备上添加共享目录）')}
              />
            ),
          }}
          renderItem={(device) => {
            const accesses = device.access || []
            const target = accesses.length === 1
              ? buildRemotePath(device.id, accesses[0].id)
              : buildRemotePath(device.id)
            return (
            <List.Item
              actions={
                device.online && onOpenPath
                  ? [
                      <Button
                        key="open"
                        size="small"
                        type="link"
                        onClick={() => onOpenPath(target)}
                      >
                        {t('打开')}
                      </Button>,
                    ]
                  : undefined
              }
            >
              <List.Item.Meta
                title={
                  <Space wrap>
                    <span>{device.name?.trim() || platformLabel(device.platform)}</span>
                    {device.username !== me?.username && <Tag color="purple">{device.username}</Tag>}
                    {device.online ? <Tag color="green">{t('在线')}</Tag> : <Tag>{t('离线')}</Tag>}
                    {!device.is_own && <Tag>{t('他人授权')}</Tag>}
                    {transportTag(device)}
                  </Space>
                }
                description={
                  <Space direction="vertical" size={2}>
                    {(device.access || []).map((access) => (
                      <span key={access.id}>
                        {access.label}
                        {access.prefix ? ` / ${access.prefix}` : ''} ·{' '}
                        {access.access === 'readwrite' ? t('读写') : t('只读')}
                      </span>
                    ))}
                  </Space>
                }
              />
            </List.Item>
            )
          }}
        />
      </div>

      <Divider style={{ margin: '4px 0' }} />

      <div>
        <Typography.Text strong>{t('传输设置')}</Typography.Text>
        <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 8 }}>
          <Space style={{ width: '100%', justifyContent: 'space-between' }}>
            <Typography.Text>{t('传输限速')}</Typography.Text>
            <Select
              size="small"
              style={{ width: 150 }}
              value={rateLimitKB}
              options={[
                { value: 0, label: t('不限速') },
                { value: 512, label: '512 KB/s' },
                { value: 1024, label: '1 MB/s' },
                { value: 2048, label: '2 MB/s' },
                { value: 5120, label: '5 MB/s' },
                { value: 10240, label: '10 MB/s' },
              ]}
              onChange={(value) => {
                setP2PRateLimitKB(Number(value))
                setRateLimitKBState(getP2PRateLimitKB())
              }}
            />
          </Space>
          <Space style={{ width: '100%', justifyContent: 'space-between' }}>
            <Typography.Text>{t('上传并发数')}</Typography.Text>
            <Select
              size="small"
              style={{ width: 150 }}
              value={uploadConcurrency}
              options={Array.from({ length: MAX_UPLOAD_CONCURRENCY }, (_, index) => ({
                value: index + 1,
                label: `${index + 1}`,
              }))}
              onChange={(value) => {
                setUploadConcurrency(Number(value))
                setUploadConcurrencyState(getUploadConcurrency())
              }}
            />
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('限速作用于远程设备之间的上传与下载；上传并发数控制同时上传的文件数量。')}
          </Typography.Text>
        </Space>
      </div>

      {audit.length > 0 && (
        <>
          <Divider style={{ margin: '4px 0' }} />
          <div>
            <Typography.Text strong>{t('最近远程访问')}</Typography.Text>
            <List
              size="small"
              dataSource={audit.slice(0, 8)}
              renderItem={(event) => (
                <List.Item>
                  <Typography.Text style={{ fontSize: 12 }} type="secondary">
                    {formatTime(event.ts)} · {event.actor_username} · {event.action}
                    {event.path ? ` · ${event.path}` : ''}
                    {event.result && event.result !== 'ok' ? ` · ${t('已拒绝')}` : ''}
                  </Typography.Text>
                </List.Item>
              )}
            />
          </div>
        </>
      )}

      <Modal
        open={Boolean(grantDevice)}
        title={grantDevice ? t('跨用户授权 · {{name}}', { name: grantDevice.name }) : ''}
        onCancel={() => setGrantDevice(null)}
        footer={null}
        destroyOnHidden
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Typography.Text type="secondary">
            {t('被授权用户登录后可在远程设备里访问指定目录；可随时撤销。')}
          </Typography.Text>
          <Input
            placeholder={t('被授权用户名')}
            value={grantGrantee}
            onChange={(event) => setGrantGrantee(event.target.value)}
          />
          <Select
            style={{ width: '100%' }}
            value={grantShare || undefined}
            placeholder={t('选择共享目录')}
            options={(grantDevice?.shares || []).map((share) => ({
              value: share.id,
              label: `${share.label}（${share.path}）${share.access === 'readonly' ? ` · ${t('只读')}` : ''}`,
            }))}
            onChange={(value) => {
              setGrantShare(value)
              const share = (grantDevice?.shares || []).find((item) => item.id === value)
              if (share?.access === 'readonly') setGrantAccess('readonly')
            }}
          />
          <Input
            placeholder={t('子目录前缀（可选），例如 docs/public')}
            value={grantPrefix}
            onChange={(event) => setGrantPrefix(event.target.value)}
          />
          <Select
            style={{ width: '100%' }}
            value={grantAccess}
            options={[
              { value: 'readonly', label: t('只读') },
              {
                value: 'readwrite',
                label: (grantDevice?.shares || []).find((item) => item.id === grantShare)?.access === 'readonly'
                  ? t('读写（共享目录为只读，不可选）')
                  : t('读写'),
                disabled:
                  (grantDevice?.shares || []).find((item) => item.id === grantShare)?.access ===
                  'readonly',
              },
            ]}
            onChange={(value) => setGrantAccess(value as 'readonly' | 'readwrite')}
          />
          <Button type="primary" loading={busy} onClick={() => void submitGrant()}>
            {t('添加授权')}
          </Button>
          <Divider style={{ margin: '6px 0' }} />
          <List
            size="small"
            dataSource={grants}
            locale={{ emptyText: t('暂无授权') }}
            renderItem={(grant) => (
              <List.Item
                actions={[
                  <Button
                    key="delete"
                    size="small"
                    type="text"
                    danger
                    loading={busy}
                    onClick={() => void removeGrant(grant.id)}
                  >
                    {t('撤销')}
                  </Button>,
                ]}
              >
                <span>
                  {grant.grantee} · {grant.share_label || grant.share_id}
                  {grant.prefix ? ` / ${grant.prefix}` : ''} ·{' '}
                  {grant.access === 'readwrite' ? t('读写') : t('只读')}
                </span>
              </List.Item>
            )}
          />
        </Space>
      </Modal>

      <Modal
        open={diagOpen}
        title={t('保活诊断')}
        onCancel={() => setDiagOpen(false)}
        footer={[
          <Button key="refresh" onClick={refreshKeepAlive}>
            {t('刷新')}
          </Button>,
          <Button key="close" type="primary" onClick={() => setDiagOpen(false)}>
            {t('知道了')}
          </Button>,
        ]}
      >
        <Space direction="vertical" size={6} style={{ width: '100%' }}>
          <Typography.Text style={{ fontSize: 12 }}>
            {t('设备')}: {keepAlive.manufacturer} {keepAlive.model}
            {keepAlive.sdkInt ? ` · Android SDK ${keepAlive.sdkInt}` : ''}
          </Typography.Text>
          <Typography.Text style={{ fontSize: 12 }}>
            {t('后台保活')}: {keepAlive.running ? t('运行中') : t('未开启')}
            {keepAlive.running
              ? ` · ${t(keepAliveTimeoutLabel(keepAlive.idleTimeoutMs))}`
              : ''}
            {' · '}
            {t('电池优化')}: {keepAlive.batteryIgnored ? t('已忽略') : t('未加入白名单')}
            {' · '}
            {t('通知权限')}: {keepAlive.notificationGranted ? t('已允许') : t('未允许')}
          </Typography.Text>
          <Typography.Text style={{ fontSize: 12 }}>
            {t('唤醒锁')}: {keepAlive.wakeLockHeld ? t('持有') : t('未持有')}
            {' · '}
            {t('Wi-Fi 锁')}: {keepAlive.wifiLockHeld ? t('持有') : t('未持有')}
            {(!keepAlive.wakeLockHeld || !keepAlive.wifiLockHeld) &&
              ` · ${t('后台唤醒锁未生效，息屏后可能掉线。')}`}
          </Typography.Text>
          <Typography.Text style={{ fontSize: 12 }}>
            {t('最近心跳')}: {formatTickAge(keepAlive.lastTickAt)} · {t('心跳次数')}:{' '}
            {keepAlive.tickCount} · {t('上次停止原因')}: {stopReasonLabel(keepAlive.lastStopReason)}
          </Typography.Text>
          <Typography.Text style={{ fontSize: 12 }}>
            {t('JS 心跳确认')}: {formatTickAge(keepAlive.lastTickAckAt)} ·{' '}
            {keepAlive.jsStalled ? t('WebView 无响应') : t('正常')}
          </Typography.Text>
          <Typography.Text style={{ fontSize: 12 }}>
            P2P: {p2pState.status}
            {p2pState.error ? ` · ${p2pState.error}` : ''}
            {p2pState.transport ? ` · ${p2pState.transport}` : ''}
          </Typography.Text>
          <pre
            style={{
              margin: 0,
              padding: 8,
              maxHeight: 240,
              overflow: 'auto',
              borderRadius: 6,
              background: 'rgba(127, 127, 127, 0.1)',
              fontSize: 11,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {keepAlive.events || t('暂无记录')}
          </pre>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {t('诊断日志同时写入手机 Download/DragonKeepAlive.log')}
          </Typography.Text>
        </Space>
      </Modal>

      <Modal
        open={bgGuideOpen}
        title={t('Android 后台保活说明')}
        onCancel={() => setBgGuideOpen(false)}
        footer={[
          <Button key="notify" onClick={() => openAndroidNotificationSettings()}>
            {t('通知设置')}
          </Button>,
          <Button key="details" onClick={() => openAndroidAppDetailsSettings()}>
            {t('应用详情')}
          </Button>,
          <Button key="close" type="primary" onClick={() => setBgGuideOpen(false)}>
            {t('知道了')}
          </Button>,
        ]}
      >
        <Typography.Paragraph>
          {t('保活只在手动开启后生效，适用于按 Home 键/返回键退到后台、锁屏等场景；开启保活后按返回键只会回到桌面而不会退出 App。从最近任务划掉 App、点击通知栏「停止保活」、在下方下拉菜单选择「关闭」或退出登录会停止保活；超过所选保活时长没有远程访问/传输后也会自动结束，再次需要时重新开启即可。')}
        </Typography.Paragraph>
        <Typography.Paragraph>
          {t('如果锁屏一段时间后仍掉线，请在系统设置中允许本应用后台运行：')}
        </Typography.Paragraph>
        <ul>
          <li>{t('小米 / 澎湃：省电策略选「无限制」，并允许自启动')}</li>
          <li>{t('华为 / 荣耀：应用启动管理改为手动管理，允许自启动和后台活动')}</li>
          <li>{t('OPPO / 一加 / 真我：耗电管理允许完全后台行为')}</li>
          <li>{t('vivo / iQOO：后台耗电管理允许后台高耗电')}</li>
          <li>{t('三星：电池 → 后台使用限制 → 从不休眠的应用')}</li>
        </ul>
      </Modal>

      {isAndroidProvider && (
        <LocalDirectoryPickerModal
          open={pickerOpen}
          busy={busy}
          onCancel={() => setPickerOpen(false)}
          onSelect={(nativePath, label) => void selectShareFolder(nativePath, label)}
        />
      )}
    </div>
  )
}
