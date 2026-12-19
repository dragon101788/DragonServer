import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { useTranslation } from 'react-i18next'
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
  Tabs,
  Tag,
  Typography,
  Upload,
} from 'antd'
import {
  ArrowLeft,
  Globe,
  KeyRound,
  Plus,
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
import { useIsMobile } from '../hooks/useIsMobile'
import {
  createAdminUser,
  deleteUser,
  getAdminUser,
  getAdminUsers,
  parseQuota,
  quotaString,
  resetAdminPassword,
  saveAdminWebdav,
  updateUserProfile,
  uploadAvatar,
  type AdminUserSummary,
  type WebdavConfig,
} from './api'
import './userManager.css'

const ROLE_OPTIONS = [
  { value: 'User', label: 'User' },
  { value: 'Admin', label: 'Admin' },
  { value: 'SuperAdmin', label: 'SuperAdmin' },
]

function rolesOf(profile: Record<string, unknown> | undefined): string[] {
  const role = profile?.role
  if (Array.isArray(role)) return role.map(String)
  return role ? [String(role)] : []
}

function avatarUrl(username: string, version = 0): string {
  return `${ensureApiBase()}/api/get_avatar/${encodeURIComponent(username)}?v=${version}`
}

/**
 * 用户管理面板：既用于「服务器设置」抽屉，也可以单独嵌入。
 * 移动端采用列表 → 详情两级导航，桌面端保持左右两栏。
 */
export default function UserManagerPanel({
  active = true,
  backRef,
}: {
  active?: boolean
  backRef?: MutableRefObject<(() => boolean) | null>
}) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const queryClient = useQueryClient()
  const isMobile = useIsMobile()
  const username = useAuthStore((state) => state.username)
  const [selected, setSelected] = useState<string | null>(null)
  const [mobileDetail, setMobileDetail] = useState(false)
  const [search, setSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)

  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: active && Boolean(username),
  })
  const roles = rolesOf(profileQuery.data)
  const isSuperAdmin = roles.includes('SuperAdmin')

  const usersQuery = useQuery({
    queryKey: ['adminUsers'],
    queryFn: getAdminUsers,
    enabled: active && isSuperAdmin,
  })

  const users = useMemo(() => usersQuery.data?.users ?? [], [usersQuery.data])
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
    if (!users.length) {
      setSelected(null)
      setMobileDetail(false)
      return
    }
    if (selected && !users.some((user) => user.username === selected)) {
      setSelected(null)
      setMobileDetail(false)
      return
    }
    // 桌面端默认选中第一个用户；移动端保持列表页，等用户主动点开。
    if (!isMobile && !selected) setSelected(users[0].username)
  }, [users, selected, isMobile])

  useEffect(() => {
    if (!backRef) return
    backRef.current = () => {
      if (isMobile && mobileDetail) {
        setMobileDetail(false)
        return true
      }
      return false
    }
    return () => {
      backRef.current = null
    }
  }, [backRef, isMobile, mobileDetail])

  // 移动端详情页按 ESC 时先退回列表，不直接关掉整个服务器设置抽屉。
  useEffect(() => {
    if (!isMobile || !mobileDetail) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // 详情页里的确认框/新建用户弹窗优先处理 ESC。
      if (document.querySelector('.ant-modal-wrap')) return
      event.preventDefault()
      event.stopPropagation()
      setMobileDetail(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [isMobile, mobileDetail])

  const openUser = (name: string) => {
    setSelected(name)
    if (isMobile) setMobileDetail(true)
  }

  const refreshUsers = () => {
    void queryClient.invalidateQueries({ queryKey: ['adminUsers'] })
  }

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
        <Result status="error" title={t('无法读取当前用户资料')} />
      </div>
    )
  }

  if (!isSuperAdmin) {
    return (
      <div className="um-center">
        <Result
          status="403"
          title={t('仅 SuperAdmin 可访问')}
          subTitle={t('用户管理用于配置账号与 WebDAV 目录映射。')}
        />
      </div>
    )
  }

  const sidebar = (
    <aside className={`um-sidebar${isMobile ? ' um-sidebar-mobile' : ''}`}>
      <div className="um-sidebar-head">
        <Button
          type="primary"
          block
          icon={<UserPlus size={16} />}
          onClick={() => setCreateOpen(true)}
        >
          {t('新建用户')}
        </Button>
        <Input
          allowClear
          prefix={<Search size={14} />}
          placeholder={t('搜索用户名 / 昵称')}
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
          <Empty description={t('没有匹配的用户')} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          filtered.map((user) => (
            <button
              type="button"
              key={user.username}
              className={`um-user${selected === user.username ? ' active' : ''}`}
              onClick={() => openUser(user.username)}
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
                  {user.has_webdav ? ' · WebDAV' : ` · ${t('未配置')}`}
                </span>
              </span>
              <span className="um-user-roles">
                {user.role.map((role) => (
                  <Tag
                    key={role}
                    color={role === 'SuperAdmin' ? 'gold' : role === 'Admin' ? 'blue' : 'default'}
                  >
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
          {t('刷新列表')}
        </Button>
      </div>
    </aside>
  )

  const detail = selected ? (
    <UserDetail
      key={selected}
      username={selected}
      currentUser={username}
      isMobile={isMobile}
      onBack={() => setMobileDetail(false)}
      onDeleted={() => {
        setSelected(null)
        setMobileDetail(false)
        refreshUsers()
      }}
    />
  ) : (
    <Empty description={t('左侧选择用户，或新建一个账号')} />
  )

  return (
    <div className="um-panel-root">
      {isMobile ? (
        mobileDetail && selected ? (
          <div className="um-mobile-detail">{detail}</div>
        ) : (
          <div className="um-mobile-list">{sidebar}</div>
        )
      ) : (
        <div className="um-body">
          {sidebar}
          <main className="um-main">{detail}</main>
        </div>
      )}

      <CreateUserModal
        open={createOpen}
        isMobile={isMobile}
        onClose={() => setCreateOpen(false)}
        onCreated={(user) => {
          setCreateOpen(false)
          refreshUsers()
          openUser(user.username)
          message.success(t('已创建用户 {{name}}', { name: user.username }))
        }}
      />
    </div>
  )
}

function CreateUserModal({
  open,
  isMobile,
  onClose,
  onCreated,
}: {
  open: boolean
  isMobile: boolean
  onClose: () => void
  onCreated: (user: AdminUserSummary) => void
}) {
  const { t } = useTranslation()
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
      title={t('新建用户')}
      open={open}
      onCancel={onClose}
      onOk={() => void submit()}
      okText={t('创建')}
      confirmLoading={loading}
      destroyOnHidden
      width={isMobile ? '92vw' : 520}
    >
      <Form
        form={form}
        layout="vertical"
        initialValues={{ role: ['User'] }}
        requiredMark={false}
      >
        <Form.Item
          name="username"
          label={t('用户名')}
          rules={[{ required: true, message: t('请输入用户名') }]}
        >
          <Input autoComplete="off" placeholder={t('只允许字母、数字、中文、-、_')} />
        </Form.Item>
        <Form.Item
          name="password"
          label={t('初始密码')}
          rules={[{ required: true, message: t('请输入初始密码') }]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="nickname" label={t('昵称')}>
          <Input placeholder={t('留空则同用户名')} />
        </Form.Item>
        <Form.Item name="role" label={t('角色')}>
          <Select mode="multiple" options={ROLE_OPTIONS} />
        </Form.Item>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('创建账号时会自动创建默认 WebDAV 配置。')}
        </Typography.Text>
      </Form>
    </Modal>
  )
}

function UserDetail({
  username,
  currentUser,
  isMobile,
  onBack,
  onDeleted,
}: {
  username: string
  currentUser: string
  isMobile: boolean
  onBack: () => void
  onDeleted: () => void
}) {
  const { t } = useTranslation()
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
    return <Result status="error" title={t('读取用户失败')} subTitle={String(query.error || '')} />
  }

  const { profile, webdav } = query.data
  const roles = rolesOf(profile)
  const nickname = String(profile.nickname || username)

  return (
    <div className="um-detail">
      <div className="um-detail-head">
        {isMobile && (
          <Button
            type="text"
            icon={<ArrowLeft size={18} />}
            aria-label={t('返回用户列表')}
            onClick={onBack}
          />
        )}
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
              <Tag
                key={role}
                color={role === 'SuperAdmin' ? 'gold' : role === 'Admin' ? 'blue' : 'default'}
              >
                {role}
              </Tag>
            ))}
            <Tag color={webdav ? 'green' : 'default'}>
              {webdav ? t('WebDAV 已配置') : t('WebDAV 未配置')}
            </Tag>
          </Space>
        </div>
      </div>

      <Tabs
        items={[
          {
            key: 'profile',
            label: t('资料'),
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
            children: (
              <WebdavPanel username={username} webdav={webdav} onSaved={refresh} />
            ),
          },
          {
            key: 'site',
            label: (
              <span>
                <Globe size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('网站')}
              </span>
            ),
            children: <SiteSettingsPanel username={username} admin onSaved={refresh} />,
          },
          {
            key: 'security',
            label: t('安全'),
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
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const [avatarVersion, setAvatarVersion] = useState(0)
  const isSuperAdmin = rolesOf(profile).includes('SuperAdmin')

  useEffect(() => {
    const legacyAi = Boolean(profile.ai_chat_enabled)
    form.setFieldsValue({
      nickname: profile.nickname || username,
      description: profile.description || '',
      role: rolesOf(profile),
      ai_server_enabled: isSuperAdmin || Boolean(profile.ai_server_enabled ?? legacyAi),
      ai_local_enabled: isSuperAdmin || Boolean(profile.ai_local_enabled ?? legacyAi),
      ai_p2p_enabled: isSuperAdmin || Boolean(profile.ai_p2p_enabled ?? legacyAi),
    })
  }, [form, profile, username, isSuperAdmin])

  const save = async () => {
    try {
      const values = await form.validateFields()
      if (isSelf && !(values.role || []).includes('SuperAdmin')) {
        message.error(t('不能移除自己的 SuperAdmin 角色'))
        return
      }
      if (isSuperAdmin) {
        values.ai_server_enabled = true
        values.ai_local_enabled = true
        values.ai_p2p_enabled = true
      }
      setSaving(true)
      await updateUserProfile(username, values)
      message.success(t('资料已保存'))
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
      message.success(t('头像已更新'))
      onSaved()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('头像上传失败'))
    }
  }

  return (
    <div className="um-panel">
      <div className="um-avatar-row">
        <Avatar
          size={72}
          src={avatarUrl(username, avatarVersion)}
          style={{ background: 'var(--dragon-primary)' }}
        >
          {String(profile.nickname || username).slice(0, 1).toUpperCase()}
        </Avatar>
        <Upload
          accept="image/*"
          showUploadList={false}
          beforeUpload={(file) => {
            void handleAvatar(file as File)
            return false
          }}
        >
          <Button>{t('更换头像')}</Button>
        </Upload>
      </div>

      <Form form={form} layout="vertical" requiredMark={false} style={{ maxWidth: 640 }}>
        <Form.Item
          name="nickname"
          label={t('昵称')}
          rules={[{ required: true, message: t('请输入昵称') }]}
        >
          <Input />
        </Form.Item>
        <Form.Item name="description" label={t('描述')}>
          <Input.TextArea rows={3} placeholder={t('可选')} />
        </Form.Item>
        <Form.Item name="role" label={t('角色')}>
          <Select mode="multiple" options={ROLE_OPTIONS} />
        </Form.Item>
        <Form.Item
          name="ai_server_enabled"
          label={t('AI 能力 · 服务器 AI')}
          valuePropName="checked"
          extra={
            isSuperAdmin
              ? t('SuperAdmin 始终拥有全部 AI 能力，无需开启。')
              : t('允许该用户使用服务器端工具（服务器主机 / 云盘文件）。关闭后该用户无权让 AI 管理服务端。')
          }
        >
          <Switch checkedChildren={t('允许')} unCheckedChildren={t('关闭')} disabled={isSuperAdmin} />
        </Form.Item>
        <Form.Item
          name="ai_local_enabled"
          label={t('AI 能力 · 本地 AI（仅当前电脑）')}
          valuePropName="checked"
          extra={t('允许该用户在电脑客户端里让 AI 只操作当前这台电脑。')}
        >
          <Switch checkedChildren={t('允许')} unCheckedChildren={t('关闭')} disabled={isSuperAdmin} />
        </Form.Item>
        <Form.Item
          name="ai_p2p_enabled"
          label={t('AI 能力 · 客户端 AI（P2P）')}
          valuePropName="checked"
          extra={t('允许该用户用手机/其他设备通过 P2P 管理自己同账号的电脑（例如手机发指令让家里电脑执行）。')}
        >
          <Switch checkedChildren={t('允许')} unCheckedChildren={t('关闭')} disabled={isSuperAdmin} />
        </Form.Item>
        <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
          {t('保存资料')}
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

interface VirtualError {
  name?: string
  path?: string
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
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const limitOptions = [
    { value: 'download', label: t('下载') },
    { value: 'upload', label: t('上传') },
    { value: 'delete', label: t('删除') },
    { value: 'shared', label: t('分享') },
  ]
  const [path, setPath] = useState('')
  const [readonly, setReadonly] = useState(false)
  const [quotaAmount, setQuotaAmount] = useState(1)
  const [quotaUnit, setQuotaUnit] = useState('GB')
  const [rows, setRows] = useState<VirtualRow[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [errors, setErrors] = useState<Record<string, VirtualError>>({})
  const [saving, setSaving] = useState(false)
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({})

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
    setErrors({})
  }, [webdav, username])

  const updateRow = (key: string, patch: Partial<VirtualRow>) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)))
    setErrors((current) => {
      if (!current[key]) return current
      const next = { ...current }
      delete next[key]
      return next
    })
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
    const nextErrors: Record<string, VirtualError> = {}
    for (const row of rows) {
      const name = row.name.trim().replace(/^\/+|\/+$/g, '')
      const rowError: VirtualError = {}
      if (!name) rowError.name = t('URL 名称不能为空')
      if (!row.path.trim()) rowError.path = t('主机路径不能为空')
      if (rowError.name || rowError.path) {
        nextErrors[row.key] = rowError
        continue
      }
      virtual_paths[`${name}/`] = {
        path: row.path.trim(),
        readonly: row.readonly,
        limits: row.limits,
      }
    }
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors)
      message.error(t('请先修正标红的虚拟目录'))
      const first = rows.find((row) => nextErrors[row.key])
      if (first) {
        requestAnimationFrame(() => {
          cardRefs.current[first.key]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        })
      }
      return
    }
    try {
      setSaving(true)
      const result = await saveAdminWebdav(username, {
        path,
        readonly,
        disk_quota: quotaString(Number(quotaAmount) || 1, quotaUnit),
        virtual_paths,
      })
      setErrors({})
      setWarnings(result.warnings || [])
      message.success(t('WebDAV 配置已保存'))
      onSaved()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="um-panel">
      {!webdav && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message={t('该用户还没有 WebDAV 配置；保存时会自动创建默认配置。')}
        />
      )}
      {warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message={t('保存成功，但有以下提醒')}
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
          <span>{t('主目录（主机路径）')}</span>
          <Input value={path} onChange={(event) => setPath(event.target.value)} />
        </label>
        <label className="um-field um-field-small">
          <span>{t('主目录只读')}</span>
          <Switch checked={readonly} onChange={setReadonly} />
        </label>
        <label className="um-field">
          <span>{t('磁盘配额')}</span>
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
        {t('虚拟目录')}
      </Divider>

      <div className="um-vp-cards">
        {rows.length === 0 && (
          <Empty description={t('暂无虚拟目录')} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        )}
        {rows.map((row, index) => {
          const rowError = errors[row.key]
          return (
            <div
              className={`um-vp-card${rowError ? ' um-vp-card-error' : ''}`}
              key={row.key}
              ref={(element) => {
                cardRefs.current[row.key] = element
              }}
            >
              <div className="um-vp-card-head">
                <span className="um-vp-index">{index + 1}</span>
                <div className="um-vp-fields">
                  <label className="um-field um-vp-name">
                    <span>{t('URL 名称')}</span>
                    <Input
                      status={rowError?.name ? 'error' : undefined}
                      value={row.name}
                      placeholder={t('例如 docs/')}
                      onChange={(event) => updateRow(row.key, { name: event.target.value })}
                    />
                    {rowError?.name && <span className="um-vp-error">{rowError.name}</span>}
                  </label>
                  <label className="um-field um-vp-path">
                    <span>{t('主机路径')}</span>
                    <Input
                      status={rowError?.path ? 'error' : undefined}
                      value={row.path}
                      placeholder={t('D:\\data\\docs 或 account/user/docs')}
                      onChange={(event) => updateRow(row.key, { path: event.target.value })}
                    />
                    {rowError?.path && <span className="um-vp-error">{rowError.path}</span>}
                  </label>
                </div>
                <Button
                  danger
                  type="text"
                  aria-label={t('删除虚拟目录')}
                  icon={<Trash2 size={16} />}
                  onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}
                />
              </div>
              <div className="um-vp-meta">
                <span className="um-vp-meta-label">{t('只读')}</span>
                <Switch
                  checked={row.readonly}
                  onChange={(checked) => updateRow(row.key, { readonly: checked })}
                />
                <span className="um-vp-meta-label">{t('权限')}</span>
                <Checkbox.Group
                  options={limitOptions}
                  value={row.limits}
                  onChange={(values) => updateRow(row.key, { limits: values as string[] })}
                />
              </div>
            </div>
          )
        })}
        <div className="um-vp-actions">
          <Button block type="dashed" icon={<Plus size={16} />} onClick={addRow}>
            {t('添加虚拟目录')}
          </Button>
          <Button
            block
            type="primary"
            icon={<Save size={15} />}
            loading={saving}
            onClick={() => void save()}
          >
            {t('保存 WebDAV 配置')}
          </Button>
        </div>
      </div>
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
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  const resetPassword = async () => {
    if (!password) {
      message.error(t('请输入新密码'))
      return
    }
    try {
      setBusy(true)
      await resetAdminPassword(username, password)
      setPassword('')
      message.success(t('密码已重置'))
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('重置失败'))
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = () => {
    if (isSelf) {
      message.error(t('不能删除当前登录用户'))
      return
    }
    modal.confirm({
      title: t('删除用户 {{name}}？', { name: username }),
      content: t('会递归删除 account 目录下的用户目录、WebDAV 配置和文件，操作不可恢复。'),
      okText: t('确认删除'),
      okButtonProps: { danger: true },
      cancelText: t('取消'),
      onOk: async () => {
        await deleteUser(username)
        message.success(t('用户已删除'))
        onDeleted()
      },
    })
  }

  return (
    <div className="um-panel" style={{ maxWidth: 720 }}>
      <Typography.Title level={5}>{t('重置密码')}</Typography.Title>
      <Space.Compact style={{ width: '100%', maxWidth: 420 }}>
        <Input.Password
          value={password}
          placeholder={t('新密码')}
          onChange={(event) => setPassword(event.target.value)}
          prefix={<KeyRound size={14} />}
        />
        <Button loading={busy} onClick={() => void resetPassword()}>
          {t('重置')}
        </Button>
      </Space.Compact>

      <Divider />

      <Typography.Title level={5} style={{ color: 'var(--dragon-muted)' }}>
        {t('危险操作')}
      </Typography.Title>
      <Alert
        type="error"
        showIcon
        message={t('删除用户会同时删除该用户的 account 目录和全部文件，请谨慎操作。')}
        style={{ marginBottom: 12 }}
      />
      <Button danger icon={<Trash2 size={15} />} disabled={isSelf} onClick={confirmDelete}>
        {t('删除用户')}
      </Button>
      {isSelf && (
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
          {t('不能删除当前登录用户。')}
        </Typography.Text>
      )}
    </div>
  )
}
