import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  App as AntdApp,
  Alert,
  Avatar,
  Button,
  Checkbox,
  Divider,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Result,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
  Upload,
} from 'antd'
import type { TableColumnsType } from 'antd'
import {
  Globe,
  KeyRound,
  LogOut,
  Save,
  Search,
  Shield,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { fetchProfile } from '../api/account'
import { ensureApiBase } from '../api/http'
import SiteSettingsPanel from '../components/settings/SiteSettingsPanel'
import { useAuthStore } from '../stores/auth'
import {
  createAdminUser,
  deleteUser,
  getAdminUser,
  getAdminUsers,
  getUserToken,
  parseQuota,
  quotaString,
  resetAdminPassword,
  saveAdminWebdav,
  updateUserProfile,
  uploadAvatar,
  type AdminUserSummary,
  type WebdavConfig,
} from './api'

const ROLE_OPTIONS = [
  { value: 'User', label: 'User' },
  { value: 'Admin', label: 'Admin' },
  { value: 'SuperAdmin', label: 'SuperAdmin' },
]

const LIMIT_OPTIONS = [
  { value: 'download', label: '下载' },
  { value: 'upload', label: '上传' },
  { value: 'delete', label: '删除' },
  { value: 'shared', label: '分享' },
]

function rolesOf(profile: Record<string, unknown> | undefined): string[] {
  const role = profile?.role
  if (Array.isArray(role)) return role.map(String)
  return role ? [String(role)] : []
}

function avatarUrl(username: string, version = 0): string {
  return `${ensureApiBase()}/api/get_avatar/${encodeURIComponent(username)}?v=${version}`
}

export default function UserManagerApp() {
  const { message } = AntdApp.useApp()
  const queryClient = useQueryClient()
  const username = useAuthStore((state) => state.username)
  const logout = useAuthStore((state) => state.logout)
  const [selected, setSelected] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)

  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: Boolean(username),
  })
  const roles = rolesOf(profileQuery.data)
  const isSuperAdmin = roles.includes('SuperAdmin')

  const usersQuery = useQuery({
    queryKey: ['adminUsers'],
    queryFn: getAdminUsers,
    enabled: isSuperAdmin,
  })

  const users = usersQuery.data?.users ?? []
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return users
    return users.filter(
      (user) =>
        user.username.toLowerCase().includes(term) ||
        user.nickname.toLowerCase().includes(term),
    )
  }, [users, search])

  useEffect(() => {
    if (!selected && users.length) setSelected(users[0].username)
    if (selected && users.length && !users.some((user) => user.username === selected)) {
      setSelected(users[0].username)
    }
  }, [users, selected])

  if (profileQuery.isLoading) {
    return (
      <div className="um-center">
        <Spin size="large" />
      </div>
    )
  }

  if (profileQuery.isError || !username) {
    return (
      <div className="um-center">
        <Result
          status="error"
          title="无法读取当前用户资料"
          extra={<Button onClick={() => (window.location.href = '/files/')}>返回文件管理器</Button>}
        />
      </div>
    )
  }

  if (!isSuperAdmin) {
    return (
      <div className="um-center">
        <Result
          status="403"
          title="仅 SuperAdmin 可访问"
          subTitle="用户管理用于配置账号与 WebDAV 目录映射。"
          extra={
            <Button type="primary" onClick={() => (window.location.href = '/files/')}>
              返回文件管理器
            </Button>
          }
        />
      </div>
    )
  }

  const refreshUsers = () => {
    void queryClient.invalidateQueries({ queryKey: ['adminUsers'] })
  }

  return (
    <div className="um-root">
      <header className="um-header">
        <div className="um-brand">
          <span className="dragon-brand-mark">D</span>
          <div>
            <Typography.Title level={4} style={{ margin: 0 }}>
              用户管理
            </Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              DragonServer · 账号与 WebDAV 目录
            </Typography.Text>
          </div>
        </div>
        <div className="um-header-right">
          <Button type="link" onClick={() => (window.location.href = '/files/')}>
            返回文件管理器
          </Button>
          <Tag color="gold">SuperAdmin</Tag>
          <span className="um-current">{username}</span>
          <Button
            type="text"
            icon={<LogOut size={16} />}
            onClick={() => {
              queryClient.clear()
              logout()
            }}
          >
            退出
          </Button>
        </div>
      </header>

      <div className="um-body">
        <aside className="um-sidebar">
          <div className="um-sidebar-head">
            <Button
              type="primary"
              block
              icon={<UserPlus size={16} />}
              onClick={() => setCreateOpen(true)}
            >
              新建用户
            </Button>
            <Input
              allowClear
              prefix={<Search size={14} />}
              placeholder="搜索用户名 / 昵称"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div className="um-user-list">
            {usersQuery.isLoading ? (
              <div className="um-center">
                <Spin />
              </div>
            ) : filtered.length === 0 ? (
              <Empty description="没有匹配的用户" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            ) : (
              filtered.map((user) => (
                <button
                  type="button"
                  key={user.username}
                  className={`um-user${selected === user.username ? ' active' : ''}`}
                  onClick={() => setSelected(user.username)}
                >
                  <Avatar
                    size={34}
                    src={avatarUrl(user.username)}
                    style={{ background: 'var(--dragon-primary)', flex: '0 0 auto' }}
                  >
                    {(user.nickname || user.username).slice(0, 1).toUpperCase()}
                  </Avatar>
                  <span className="um-user-main">
                    <span className="um-user-name">{user.nickname || user.username}</span>
                    <span className="um-user-meta">
                      {user.username}
                      {user.has_webdav ? ' · WebDAV' : ' · 未配置'}
                    </span>
                  </span>
                  <span className="um-user-roles">
                    {user.role.map((role) => (
                      <Tag key={role} color={role === 'SuperAdmin' ? 'gold' : role === 'Admin' ? 'blue' : 'default'}>
                        {role}
                      </Tag>
                    ))}
                  </span>
                </button>
              ))
            )}
          </div>
          <div className="um-sidebar-foot">
            <Button
              type="text"
              size="small"
              icon={<Shield size={14} />}
              onClick={(event) => {
                event.stopPropagation()
                refreshUsers()
              }}
            >
              刷新列表
            </Button>
          </div>
        </aside>

        <main className="um-main">
          {selected ? (
            <UserDetail
              key={selected}
              username={selected}
              currentUser={username}
              onDeleted={() => {
                setSelected(null)
                refreshUsers()
              }}
            />
          ) : (
            <Empty description="左侧选择用户，或新建一个账号" />
          )}
        </main>
      </div>

      <CreateUserModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(user) => {
          setCreateOpen(false)
          refreshUsers()
          setSelected(user.username)
          message.success(`已创建用户 ${user.username}`)
        }}
      />
    </div>
  )
}

function CreateUserModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: (user: AdminUserSummary) => void
}) {
  const { message } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [loading, setLoading] = useState(false)

  const submit = async () => {
    try {
      const values = await form.validateFields()
      setLoading(true)
      const user = await createAdminUser({
        username: values.username,
        password: values.password,
        nickname: values.nickname,
        role: values.role,
        create_webdav: true,
      })
      form.resetFields()
      onCreated(user)
    } catch (error) {
      if (error instanceof Error) message.error(error.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal
      title="新建用户"
      open={open}
      onCancel={onClose}
      onOk={() => void submit()}
      okText="创建"
      confirmLoading={loading}
      destroyOnHidden
    >
      <Form
        form={form}
        layout="vertical"
        initialValues={{ role: ['User'] }}
        requiredMark={false}
      >
        <Form.Item
          name="username"
          label="用户名"
          rules={[{ required: true, message: '请输入用户名' }]}
        >
          <Input autoComplete="off" placeholder="只允许字母、数字、中文、-、_" />
        </Form.Item>
        <Form.Item
          name="password"
          label="初始密码"
          rules={[{ required: true, message: '请输入初始密码' }]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="nickname" label="昵称">
          <Input placeholder="留空则同用户名" />
        </Form.Item>
        <Form.Item name="role" label="角色">
          <Select mode="multiple" options={ROLE_OPTIONS} />
        </Form.Item>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          创建账号时会自动创建默认 WebDAV 配置。
        </Typography.Text>
      </Form>
    </Modal>
  )
}

function UserDetail({
  username,
  currentUser,
  onDeleted,
}: {
  username: string
  currentUser: string
  onDeleted: () => void
}) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['adminUser', username],
    queryFn: () => getAdminUser(username),
  })

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['adminUser', username] })
    void queryClient.invalidateQueries({ queryKey: ['adminUsers'] })
  }

  if (query.isLoading) {
    return (
      <div className="um-center">
        <Spin />
      </div>
    )
  }
  if (query.isError || !query.data) {
    return <Result status="error" title="读取用户失败" subTitle={String(query.error || '')} />
  }

  const { profile, webdav } = query.data
  const roles = rolesOf(profile)
  const nickname = String(profile.nickname || username)

  return (
    <div className="um-detail">
      <div className="um-detail-head">
        <Avatar size={56} src={avatarUrl(username)} style={{ background: 'var(--dragon-primary)' }}>
          {nickname.slice(0, 1).toUpperCase()}
        </Avatar>
        <div className="um-detail-title">
          <Typography.Title level={4} style={{ margin: 0 }}>
            {nickname}
          </Typography.Title>
          <Space size={6} wrap>
            <Typography.Text type="secondary">{username}</Typography.Text>
            {roles.map((role) => (
              <Tag key={role} color={role === 'SuperAdmin' ? 'gold' : role === 'Admin' ? 'blue' : 'default'}>
                {role}
              </Tag>
            ))}
            <Tag color={webdav ? 'green' : 'default'}>
              {webdav ? 'WebDAV 已配置' : 'WebDAV 未配置'}
            </Tag>
          </Space>
        </div>
      </div>

      <Tabs
        items={[
          {
            key: 'profile',
            label: '资料',
            children: (
              <ProfilePanel
                username={username}
                profile={profile}
                isSelf={username === currentUser}
                onSaved={refresh}
              />
            ),
          },
          {
            key: 'webdav',
            label: 'WebDAV',
            children: <WebdavPanel username={username} webdav={webdav} onSaved={refresh} />,
          },
          {
            key: 'site',
            label: (
              <span>
                <Globe size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
                网站
              </span>
            ),
            children: <SiteSettingsPanel username={username} admin onSaved={refresh} />,
          },
          {
            key: 'security',
            label: '安全',
            children: (
              <SecurityPanel
                username={username}
                isSelf={username === currentUser}
                onDeleted={onDeleted}
              />
            ),
          },
        ]}
      />
    </div>
  )
}

function ProfilePanel({
  username,
  profile,
  isSelf,
  onSaved,
}: {
  username: string
  profile: Record<string, unknown>
  isSelf: boolean
  onSaved: () => void
}) {
  const { message } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const [avatarVersion, setAvatarVersion] = useState(0)

  useEffect(() => {
    form.setFieldsValue({
      nickname: profile.nickname || username,
      description: profile.description || '',
      role: rolesOf(profile),
    })
  }, [form, profile, username])

  const save = async () => {
    try {
      const values = await form.validateFields()
      if (isSelf && !(values.role || []).includes('SuperAdmin')) {
        message.error('不能移除自己的 SuperAdmin 角色')
        return
      }
      setSaving(true)
      await updateUserProfile(username, values)
      message.success('资料已保存')
      onSaved()
    } catch (error) {
      if (error instanceof Error) message.error(error.message)
    } finally {
      setSaving(false)
    }
  }

  const handleAvatar = async (file: File) => {
    try {
      await uploadAvatar(username, file)
      setAvatarVersion((value) => value + 1)
      message.success('头像已更新')
      onSaved()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '头像上传失败')
    }
  }

  return (
    <div className="um-panel">
      <div className="um-avatar-row">
        <Avatar size={72} src={avatarUrl(username, avatarVersion)} style={{ background: 'var(--dragon-primary)' }}>
          {(String(profile.nickname || username)).slice(0, 1).toUpperCase()}
        </Avatar>
        <Upload
          accept="image/*"
          showUploadList={false}
          beforeUpload={(file) => {
            void handleAvatar(file as File)
            return false
          }}
        >
          <Button>更换头像</Button>
        </Upload>
      </div>

      <Form form={form} layout="vertical" requiredMark={false} style={{ maxWidth: 640 }}>
        <Form.Item
          name="nickname"
          label="昵称"
          rules={[{ required: true, message: '请输入昵称' }]}
        >
          <Input />
        </Form.Item>
        <Form.Item name="description" label="描述">
          <Input.TextArea rows={3} placeholder="可选" />
        </Form.Item>
        <Form.Item name="role" label="角色">
          <Select mode="multiple" options={ROLE_OPTIONS} />
        </Form.Item>
        <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
          保存资料
        </Button>
      </Form>
    </div>
  )
}

interface VirtualRow {
  key: string
  name: string
  path: string
  readonly: boolean
  limits: string[]
}

function WebdavPanel({
  username,
  webdav,
  onSaved,
}: {
  username: string
  webdav: WebdavConfig | null
  onSaved: () => void
}) {
  const { message } = AntdApp.useApp()
  const [path, setPath] = useState('')
  const [readonly, setReadonly] = useState(false)
  const [quotaAmount, setQuotaAmount] = useState(1)
  const [quotaUnit, setQuotaUnit] = useState('GB')
  const [rows, setRows] = useState<VirtualRow[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const quota = parseQuota(webdav?.disk_quota)
    setPath(webdav?.path || `account/${username}/webdav`)
    setReadonly(Boolean(webdav?.readonly))
    setQuotaAmount(quota.amount)
    setQuotaUnit(quota.unit)
    setRows(
      Object.entries(webdav?.virtual_paths || {}).map(([name, item], index) => ({
        key: `${name}-${index}`,
        name,
        path: item.path,
        readonly: item.readonly,
        limits: item.limits,
      })),
    )
    setWarnings([])
  }, [webdav, username])

  const updateRow = (key: string, patch: Partial<VirtualRow>) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  }

  const addRow = () => {
    setRows((current) => [
      ...current,
      {
        key: `new-${Date.now()}-${current.length}`,
        name: `new_${current.length + 1}/`,
        path: '',
        readonly: false,
        limits: [],
      },
    ])
  }

  const save = async () => {
    const virtual_paths: WebdavConfig['virtual_paths'] = {}
    for (const row of rows) {
      const name = row.name.trim().replace(/^\/+|\/+$/g, '')
      if (!name) {
        message.error('虚拟目录名称不能为空')
        return
      }
      if (!row.path.trim()) {
        message.error(`虚拟目录 ${name} 的路径不能为空`)
        return
      }
      virtual_paths[`${name}/`] = {
        path: row.path.trim(),
        readonly: row.readonly,
        limits: row.limits,
      }
    }
    try {
      setSaving(true)
      const result = await saveAdminWebdav(username, {
        path,
        readonly,
        disk_quota: quotaString(Number(quotaAmount) || 1, quotaUnit),
        virtual_paths,
      })
      setWarnings(result.warnings || [])
      message.success('WebDAV 配置已保存')
      onSaved()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const columns: TableColumnsType<VirtualRow> = [
    {
      title: 'URL 名称',
      dataIndex: 'name',
      width: 170,
      render: (_, row) => (
        <Input value={row.name} onChange={(event) => updateRow(row.key, { name: event.target.value })} />
      ),
    },
    {
      title: '主机路径',
      dataIndex: 'path',
      render: (_, row) => (
        <Input
          value={row.path}
          placeholder="D:\\data\\docs 或 account/user/docs"
          onChange={(event) => updateRow(row.key, { path: event.target.value })}
        />
      ),
    },
    {
      title: '只读',
      dataIndex: 'readonly',
      width: 70,
      render: (_, row) => (
        <Switch checked={row.readonly} onChange={(checked) => updateRow(row.key, { readonly: checked })} />
      ),
    },
    {
      title: '权限',
      dataIndex: 'limits',
      width: 300,
      render: (_, row) => (
        <Checkbox.Group
          options={LIMIT_OPTIONS}
          value={row.limits}
          onChange={(values) => updateRow(row.key, { limits: values as string[] })}
        />
      ),
    },
    {
      title: '',
      width: 48,
      render: (_, row) => (
        <Button
          danger
          type="text"
          icon={<Trash2 size={15} />}
          onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}
        />
      ),
    },
  ]

  return (
    <div className="um-panel">
      {!webdav && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="该用户还没有 WebDAV 配置；保存时会自动创建默认配置。"
        />
      )}
      {warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="保存成功，但有以下提醒"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {warnings.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          }
        />
      )}

      <div className="um-webdav-grid">
        <label className="um-field">
          <span>主目录（主机路径）</span>
          <Input value={path} onChange={(event) => setPath(event.target.value)} />
        </label>
        <label className="um-field um-field-small">
          <span>主目录只读</span>
          <Switch checked={readonly} onChange={setReadonly} />
        </label>
        <label className="um-field">
          <span>磁盘配额</span>
          <Space.Compact style={{ width: '100%' }}>
            <InputNumber
              min={1}
              value={quotaAmount}
              onChange={(value) => setQuotaAmount(Number(value) || 1)}
              style={{ width: '100%' }}
            />
            <Select
              value={quotaUnit}
              onChange={setQuotaUnit}
              options={['KB', 'MB', 'GB', 'TB'].map((unit) => ({ value: unit, label: unit }))}
              style={{ width: 90 }}
            />
          </Space.Compact>
        </label>
      </div>

      <Divider titlePlacement="start" plain>
        虚拟目录
      </Divider>
      <Table<VirtualRow>
        rowKey="key"
        size="small"
        pagination={false}
        columns={columns}
        dataSource={rows}
        scroll={{ x: 900 }}
        locale={{ emptyText: '暂无虚拟目录' }}
      />
      <Space style={{ marginTop: 12 }}>
        <Button onClick={addRow}>添加虚拟目录</Button>
        <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
          保存 WebDAV 配置
        </Button>
      </Space>
    </div>
  )
}

function SecurityPanel({
  username,
  isSelf,
  onDeleted,
}: {
  username: string
  isSelf: boolean
  onDeleted: () => void
}) {
  const { message, modal } = AntdApp.useApp()
  const [password, setPassword] = useState('')
  const [tokenDays, setTokenDays] = useState(30)
  const [busy, setBusy] = useState(false)

  const resetPassword = async () => {
    if (!password) {
      message.error('请输入新密码')
      return
    }
    try {
      setBusy(true)
      await resetAdminPassword(username, password)
      setPassword('')
      message.success('密码已重置')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '重置失败')
    } finally {
      setBusy(false)
    }
  }

  const generateToken = async () => {
    try {
      setBusy(true)
      const result = await getUserToken(username, tokenDays)
      modal.success({
        title: `已生成 ${tokenDays} 天令牌`,
        width: 620,
        content: (
          <div style={{ marginTop: 12 }}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
              复制后请妥善保存；出于安全原因，之后无法再次查看完整令牌。
            </Typography.Paragraph>
            <Typography.Paragraph copyable={{ text: result.access_token }} code style={{ wordBreak: 'break-all' }}>
              {result.access_token}
            </Typography.Paragraph>
          </div>
        ),
      })
    } catch (error) {
      message.error(error instanceof Error ? error.message : '生成失败')
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = () => {
    if (isSelf) {
      message.error('不能删除当前登录用户')
      return
    }
    modal.confirm({
      title: `删除用户 ${username}？`,
      content: '会递归删除 account 目录下的用户目录、WebDAV 配置和文件，操作不可恢复。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await deleteUser(username)
        message.success('用户已删除')
        onDeleted()
      },
    })
  }

  return (
    <div className="um-panel" style={{ maxWidth: 720 }}>
      <Typography.Title level={5}>重置密码</Typography.Title>
      <Space.Compact style={{ width: '100%', maxWidth: 420 }}>
        <Input.Password
          value={password}
          placeholder="新密码"
          onChange={(event) => setPassword(event.target.value)}
          prefix={<KeyRound size={14} />}
        />
        <Button loading={busy} onClick={() => void resetPassword()}>
          重置
        </Button>
      </Space.Compact>

      <Divider />

      <Typography.Title level={5}>生成访问令牌</Typography.Title>
      <Space>
        <InputNumber
          min={1}
          max={3650}
          value={tokenDays}
          onChange={(value) => setTokenDays(Number(value) || 30)}
          addonAfter="天"
        />
        <Button loading={busy} onClick={() => void generateToken()}>
          生成令牌
        </Button>
      </Space>

      <Divider />

      <Typography.Title level={5} style={{ color: 'var(--dragon-muted)' }}>
        危险操作
      </Typography.Title>
      <Alert
        type="error"
        showIcon
        message="删除用户会同时删除该用户的 account 目录和全部文件，请谨慎操作。"
        style={{ marginBottom: 12 }}
      />
      <Button danger icon={<Trash2 size={15} />} disabled={isSelf} onClick={confirmDelete}>
        删除用户
      </Button>
      {isSelf && (
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
          不能删除当前登录用户。
        </Typography.Text>
      )}
    </div>
  )
}
