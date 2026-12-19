import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, Drawer, Menu, Segmented, Spin, Tag } from 'antd'
import {
  Activity,
  Keyboard,
  Bot,
  CloudCog,
  Database,
  Globe,
  HardDrive,
  Languages,
  Laptop,
  Link,
  Mail,
  ScrollText,
  Server,
  Share2,
  Shield,
  User,
  Users,
} from 'lucide-react'
import { fetchProfile } from '../../api/account'
import { useAuthStore } from '../../stores/auth'
import { useIsMobile } from '../../hooks/useIsMobile'
import { useTranslation } from 'react-i18next'
import {
  InterfacePanel,
  ProfilePanel,
  SecurityPanel,
  StoragePanel,
} from './PersonalSettingsPanels'
import SiteSettingsPanel from './SiteSettingsPanel'
import CacheSettingsPanel from './CacheSettingsPanel'
import AiCapabilityPanel from './AiCapabilityPanel'
import DesktopClientPanel from './DesktopClientPanel'
import ShortcutsPanel from './ShortcutsPanel'
import ServerConnectionPanel from '../server/ServerConnectionPanel'
import '../server/serverSettings.css'

const UserManagerPanel = lazy(() => import('../../userManager/UserManagerPanel'))
const SupervisorPanel = lazy(() => import('../server/SupervisorPanel'))
const EmailPanel = lazy(() => import('../server/EmailPanel'))
const AliyunPanel = lazy(() => import('../server/AliyunPanel'))
const SiteHostingPanel = lazy(() => import('../server/SiteHostingPanel'))
const AiDefaultsPanel = lazy(() => import('../server/AiDefaultsPanel'))
const PerformanceMonitorPanel = lazy(() => import('../server/PerformanceMonitorPanel'))
const DiskLogPanel = lazy(() => import('../server/DiskLogPanel'))
const ShareManagerPanel = lazy(() => import('./ShareManagerPanel'))
const P2PDevicesPanel = lazy(() => import('./P2PDevicesPanel'))

export type SettingsSection =
  | 'profile'
  | 'storage'
  | 'shares'
  | 'p2p'
  | 'cache'
  | 'interface'
  | 'ai-capability'
  | 'shortcuts'
  | 'desktop'
  | 'site'
  | 'security'
  | 'connection'
  | 'users'
  | 'supervisor'
  | 'email'
  | 'aliyun'
  | 'site-hosting'
  | 'ai'
  | 'monitor'
  | 'disk-log'

const ADMIN_SECTIONS: SettingsSection[] = [
  'users',
  'supervisor',
  'email',
  'aliyun',
  'site-hosting',
  'ai',
  'monitor',
  'disk-log',
]

function PanelFallback() {
  return (
    <div className="ss-center">
      <Spin />
    </div>
  )
}

export default function SettingsDrawer({
  open,
  onClose,
  initialSection = 'profile',
  backRef,
  currentPath,
  sitePrefill,
  onNavigate,
}: {
  open: boolean
  onClose: () => void
  initialSection?: SettingsSection
  backRef?: MutableRefObject<(() => boolean) | null>
  currentPath?: string
  sitePrefill?: string | null
  /** 从设置面板内直接跳转到文件管理器中的路径（会同时关闭设置）。 */
  onNavigate?: (path: string) => void
}) {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const username = useAuthStore((state) => state.username)
  const queryClient = useQueryClient()
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const panelBackRef = useRef<(() => boolean) | null>(null)

  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: Boolean(username) && open,
  })
  const profile = profileQuery.data
  const rawRole = profile?.role
  const roles = Array.isArray(rawRole)
    ? rawRole.map(String)
    : rawRole
      ? [String(rawRole)]
      : []
  const isSuperAdmin = roles.includes('SuperAdmin')
  const isAdmin = roles.includes('Admin')
  const roleLabel = isSuperAdmin ? 'SuperAdmin' : isAdmin ? 'Admin' : t('普通用户')
  const roleColor = isSuperAdmin ? 'gold' : isAdmin ? 'blue' : 'default'
  const desktopSettingsAvailable = Boolean(
    window.dragonDesktop?.getClientSettings && window.dragonDesktop?.saveClientSettings,
  )

  const sections = [
    { key: 'profile', icon: <User size={15} />, label: t('个人资料') },
    { key: 'storage', icon: <HardDrive size={15} />, label: t('存储与目录') },
    { key: 'shares', icon: <Share2 size={15} />, label: t('我的分享') },
    { key: 'p2p', icon: <Share2 size={15} />, label: t('设备互联') },
    { key: 'cache', icon: <Database size={15} />, label: t('本地缓存') },
    { key: 'interface', icon: <Languages size={15} />, label: t('界面') },
    { key: 'ai-capability', icon: <Bot size={15} />, label: t('AI 能力') },
    ...(!isMobile
      ? [{ key: 'shortcuts', icon: <Keyboard size={15} />, label: t('快捷键') }]
      : []),
    ...(desktopSettingsAvailable
      ? [{ key: 'desktop', icon: <Laptop size={15} />, label: t('桌面客户端') }]
      : []),
    { key: 'site', icon: <Globe size={15} />, label: t('网站') },
    { key: 'security', icon: <Shield size={15} />, label: t('安全') },
    { key: 'connection', icon: <Link size={15} />, label: t('服务器连接设置') },
    ...(isSuperAdmin
      ? [
          { key: 'users', icon: <Users size={15} />, label: t('用户管理') },
          { key: 'supervisor', icon: <Server size={15} />, label: t('服务与任务') },
          { key: 'email', icon: <Mail size={15} />, label: t('邮件与告警') },
          { key: 'aliyun', icon: <CloudCog size={15} />, label: t('阿里云与证书') },
          { key: 'site-hosting', icon: <Globe size={15} />, label: t('站点托管') },
          { key: 'ai', icon: <Bot size={15} />, label: t('AI 默认') },
          { key: 'monitor', icon: <Activity size={15} />, label: t('性能监控') },
          { key: 'disk-log', icon: <ScrollText size={15} />, label: t('磁盘操作日志') },
        ]
      : []),
  ]
  const allowedKeys = sections.map((item) => item.key)
  const currentSection = allowedKeys.includes(section) ? section : 'profile'

  useEffect(() => {
    if (!open) return
    setSection(allowedKeys.includes(initialSection) ? initialSection : 'profile')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSection, isSuperAdmin])

  useEffect(() => {
    if (!backRef || !open) return
    const handler = () => {
      if (!isMobile) return false
      if (currentSection === 'users') return panelBackRef.current?.() ?? false
      return false
    }
    backRef.current = handler
    return () => {
      if (backRef.current === handler) backRef.current = null
    }
  }, [backRef, isMobile, open, currentSection])

  const renderSection = () => {
    if (!username) {
      return (
        <div className="ss-panel">
          <Alert type="warning" showIcon message={t('请先登录')} />
        </div>
      )
    }
    if (profileQuery.isLoading) {
      return (
        <div className="ss-center">
          <Spin />
        </div>
      )
    }
    if (ADMIN_SECTIONS.includes(currentSection) && !isSuperAdmin) {
      return (
        <div className="ss-panel">
          <Alert type="warning" showIcon message={t('仅 SuperAdmin 可访问此设置')} />
        </div>
      )
    }
    if (currentSection === 'profile') {
      return (
        <div className="ss-panel">
          <ProfilePanel
            username={username}
            profile={profile || {}}
            onSaved={() => {
              void queryClient.invalidateQueries({ queryKey: ['profile', username] })
            }}
          />
        </div>
      )
    }
    if (currentSection === 'storage') {
      return (
        <div className="ss-panel">
          <StoragePanel username={username} active={open} />
        </div>
      )
    }
    if (currentSection === 'shares') {
      return <ShareManagerPanel active={open} />
    }
    if (currentSection === 'p2p') {
      return (
        <div className="ss-panel">
          <P2PDevicesPanel
            active={open}
            onOpenPath={
              onNavigate
                ? (path) => {
                    onClose()
                    onNavigate(path)
                  }
                : undefined
            }
          />
        </div>
      )
    }
    if (currentSection === 'cache') {
      return (
        <div className="ss-panel">
          <CacheSettingsPanel active={open} />
        </div>
      )
    }
    if (currentSection === 'interface') {
      return (
        <div className="ss-panel">
          <InterfacePanel />
        </div>
      )
    }
    if (currentSection === 'ai-capability') {
      return (
        <div className="ss-panel">
          <AiCapabilityPanel active={open} />
        </div>
      )
    }
    if (currentSection === 'shortcuts') {
      return (
        <div className="ss-panel">
          <ShortcutsPanel />
        </div>
      )
    }
    if (currentSection === 'desktop') {
      return (
        <div className="ss-panel">
          <DesktopClientPanel active={open} />
        </div>
      )
    }
    if (currentSection === 'site') {
      return (
        <div className="ss-panel">
          <SiteSettingsPanel
            username={username}
            currentPath={currentPath}
            prefillSource={sitePrefill}
          />
        </div>
      )
    }
    if (currentSection === 'security') {
      return (
        <div className="ss-panel">
          <SecurityPanel />
        </div>
      )
    }
    if (currentSection === 'connection') {
      return <ServerConnectionPanel active={open} admin={isSuperAdmin} />
    }
    if (currentSection === 'users') {
      return <UserManagerPanel active={open} backRef={panelBackRef} />
    }
    if (currentSection === 'supervisor') {
      return <SupervisorPanel active={open} />
    }
    if (currentSection === 'email') {
      return <EmailPanel active={open} />
    }
    if (currentSection === 'aliyun') {
      return <AliyunPanel active={open} />
    }
    if (currentSection === 'site-hosting') {
      return <SiteHostingPanel active={open} />
    }
    if (currentSection === 'monitor') {
      return <PerformanceMonitorPanel active={open} />
    }
    if (currentSection === 'disk-log') {
      return <DiskLogPanel active={open} />
    }
    return <AiDefaultsPanel active={open} />
  }

  return (
    <Drawer
      title={
        <span className="ss-title">
          {t('设置')}
          {username && <Tag color={roleColor}>{roleLabel}</Tag>}
        </span>
      }
      open={open}
      onClose={onClose}
      width={isMobile ? '100%' : 960}
      rootClassName="ss-drawer"
      styles={{
        body: {
          padding: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        },
      }}
    >
      <div className="ss-body">
        {isMobile ? (
          <div className="ss-segmented">
            <Segmented
              block
              value={currentSection}
              options={sections.map((item) => ({ value: item.key, label: item.label }))}
              onChange={(value) => setSection(value as SettingsSection)}
            />
          </div>
        ) : (
          <nav className="ss-nav">
            <Menu
              mode="inline"
              selectedKeys={[currentSection]}
              items={sections}
              onClick={({ key }) => setSection(key as SettingsSection)}
            />
          </nav>
        )}
        <div className="ss-content">
          <Suspense fallback={<PanelFallback />}>{renderSection()}</Suspense>
        </div>
      </div>
    </Drawer>
  )
}
