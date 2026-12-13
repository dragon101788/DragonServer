import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { Drawer, Menu, Segmented, Spin, Tag } from 'antd'
import { CloudCog, Users } from 'lucide-react'
import { useIsMobile } from '../../hooks/useIsMobile'
import './serverSettings.css'

const UserManagerPanel = lazy(() => import('../../userManager/UserManagerPanel'))
const AliyunPanel = lazy(() => import('./AliyunPanel'))

export type ServerSettingsSection = 'users' | 'aliyun'

const NAV_ITEMS = [
  { key: 'users', icon: <Users size={15} />, label: '用户管理' },
  { key: 'aliyun', icon: <CloudCog size={15} />, label: '阿里云与证书' },
]

function PanelFallback() {
  return (
    <div className="ss-center">
      <Spin />
    </div>
  )
}

export default function ServerSettingsDrawer({
  open,
  onClose,
  initialSection = 'users',
  backRef,
}: {
  open: boolean
  onClose: () => void
  initialSection?: ServerSettingsSection
  /** 供 FilesView 的返回键/ESC 优先处理移动端二级页面。 */
  backRef?: MutableRefObject<(() => boolean) | null>
}) {
  const isMobile = useIsMobile()
  const [section, setSection] = useState<ServerSettingsSection>(initialSection)
  const panelBackRef = useRef<(() => boolean) | null>(null)

  useEffect(() => {
    if (open) setSection(initialSection)
  }, [open, initialSection])

  useEffect(() => {
    if (!backRef || !open) return
    const handler = () => {
      if (!isMobile) return false
      if (section === 'users') return panelBackRef.current?.() ?? false
      return false
    }
    backRef.current = handler
    return () => {
      if (backRef.current === handler) backRef.current = null
    }
  }, [backRef, isMobile, open, section])

  const content =
    section === 'users' ? (
      <UserManagerPanel active={open} backRef={panelBackRef} />
    ) : (
      <AliyunPanel active={open} />
    )

  return (
    <Drawer
      title={
        <span className="ss-title">
          服务器设置
          <Tag color="gold">SuperAdmin</Tag>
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
              value={section}
              options={[
                { value: 'users', label: '用户管理' },
                { value: 'aliyun', label: '阿里云与证书' },
              ]}
              onChange={(value) => setSection(value as ServerSettingsSection)}
            />
          </div>
        ) : (
          <nav className="ss-nav">
            <Menu
              mode="inline"
              selectedKeys={[section]}
              items={NAV_ITEMS}
              onClick={({ key }) => setSection(key as ServerSettingsSection)}
            />
          </nav>
        )}
        <div className="ss-content">
          <Suspense fallback={<PanelFallback />}>{content}</Suspense>
        </div>
      </div>
    </Drawer>
  )
}
