import { useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import type { MenuProps } from 'antd'
import {
  Avatar,
  Button,
  Drawer,
  Dropdown,
  Grid,
  Layout,
  Menu,
  Progress,
  Tooltip,
} from 'antd'
import { useQuery } from '@tanstack/react-query'
import {
  Folder,
  FolderOpen,
  HardDrive,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Settings,
  Share2,
  Sun,
  User,
} from 'lucide-react'
import { encodePath, getQuota, listDirectory, normalizePath } from '../../api/webdav'
import { useAuthStore } from '../../stores/auth'
import { useUiStore } from '../../stores/ui'
import { formatBytes } from '../../utils/format'

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const navigate = useNavigate()
  const location = useLocation()
  const activePath = normalizePath(location.pathname)
  const quotaQuery = useQuery({
    queryKey: ['quota'],
    queryFn: getQuota,
    staleTime: 60_000,
  })
  const rootQuery = useQuery({
    queryKey: ['dir', '/'],
    queryFn: ({ signal }) => listDirectory('/', signal),
    staleTime: 60_000,
  })
  const directories = (rootQuery.data?.entries ?? []).filter(
    (entry) => entry.type === 'directory',
  )
  const quota = quotaQuery.data
  const percent =
    quota && quota.total > 0
      ? Math.min(100, Math.round((quota.used / quota.total) * 100))
      : 0

  const menuItems: MenuProps['items'] = [
    { key: '/', icon: <FolderOpen size={16} />, label: '我的文件' },
    ...(directories.length
      ? [{ type: 'divider' as const }]
      : []),
    ...directories.map((entry) => ({
      key: entry.path,
      icon: <Folder size={16} />,
      label: entry.name,
    })),
    { type: 'divider' as const },
    { key: 'shared', icon: <Share2 size={16} />, label: '共享（即将支持）', disabled: true },
    { key: 'settings', icon: <Settings size={16} />, label: '设置（即将支持）', disabled: true },
  ]

  const selectedKeys =
    activePath === '/' || directories.some((entry) => entry.path === activePath)
      ? [activePath]
      : []

  return (
    <div
      className="dragon-sidebar-content"
      style={{
        height: '100%',
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--dragon-sidebar)',
      }}
    >
      <div className="dragon-brand">
        <span className="dragon-brand-mark">D</span>
        Dragon 云盘
      </div>

      <div className="dragon-quota-card">
        <div className="quota-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <HardDrive size={14} />
            存储空间
          </span>
          <span>{percent}%</span>
        </div>
        <Progress
          percent={percent}
          showInfo={false}
          size="small"
          strokeColor="#36cfc9"
          trailColor="rgba(255,255,255,.12)"
        />
        <div className="quota-meta">
          {quota
            ? `已用 ${formatBytes(quota.used)} / ${formatBytes(quota.total)}`
            : '正在读取配额…'}
        </div>
      </div>

      <Menu
        theme="dark"
        mode="inline"
        selectedKeys={selectedKeys}
        style={{ background: 'transparent', flex: 1, borderInlineEnd: 0, overflowY: 'auto' }}
        items={menuItems}
        onClick={({ key }) => {
          if (key === 'shared' || key === 'settings') return
          navigate(`/${key === '/' ? '' : encodePath(key)}`)
          onNavigate?.()
        }}
      />
    </div>
  )
}

export default function AppShell() {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const screens = Grid.useBreakpoint()
  const isMobile = !screens.lg
  const username = useAuthStore((state) => state.username)
  const logout = useAuthStore((state) => state.logout)
  const mode = useUiStore((state) => state.theme)
  const toggleTheme = useUiStore((state) => state.toggleTheme)

  const userMenu = {
    items: [
      { key: 'account', label: username ? `账号：${username}` : '账号', disabled: true },
      { type: 'divider' as const },
      { key: 'logout', icon: <LogOut size={14} />, label: '退出登录' },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'logout') logout()
    },
  }

  return (
    <Layout className="dragon-shell">
      {isMobile ? (
        <Drawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          placement="left"
          width={260}
          closable={false}
          styles={{
            body: { padding: 0, background: '#101827' },
            header: { display: 'none' },
          }}
        >
          <SidebarContent onNavigate={() => setDrawerOpen(false)} />
        </Drawer>
      ) : (
        <Layout.Sider width={260} className="dragon-sider">
          <SidebarContent />
        </Layout.Sider>
      )}

      <Layout>
        <Layout.Header className="dragon-header">
          {isMobile && (
            <Button
              type="text"
              aria-label="打开导航"
              icon={<MenuIcon size={18} />}
              onClick={() => setDrawerOpen(true)}
            />
          )}
          <span className="dragon-header-title">我的文件</span>
          <div className="dragon-header-spacer" />
          <Tooltip title={mode === 'dark' ? '切换浅色' : '切换深色'}>
            <Button
              type="text"
              aria-label="切换主题"
              icon={mode === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
              onClick={toggleTheme}
            />
          </Tooltip>
          <Dropdown menu={userMenu} trigger={['click']}>
            <Button type="text" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <Avatar size={26} icon={<User size={14} />} />
              {!isMobile && <span>{username}</span>}
            </Button>
          </Dropdown>
        </Layout.Header>

        <Layout.Content className="dragon-content">
          <Outlet />
        </Layout.Content>
      </Layout>
    </Layout>
  )
}
