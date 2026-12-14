import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Avatar,
  Button,
  Divider,
  Drawer,
  Form,
  Input,
  InputNumber,
  Progress,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
  Upload,
} from 'antd'
import { Globe, KeyRound, Languages, Save, Shield } from 'lucide-react'
import { fetchProfile } from '../../api/account'
import { saveAgentPreferences } from '../../chat/api'
import { ensureApiBase } from '../../api/http'
import { getStoredToken } from '../../api/token'
import { getQuota } from '../../api/webdav'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '../../stores/auth'
import { useUiStore, type FileOpenMode } from '../../stores/ui'
import { useIsMobile } from '../../hooks/useIsMobile'
import { formatBytes } from '../../utils/format'
import SiteSettingsPanel from './SiteSettingsPanel'
import {
  changeMyPassword,
  getMyWebdav,
  getUserToken,
  updateUserProfile,
  uploadAvatar,
} from '../../userManager/api'

const LIMIT_LABELS: Record<string, string> = {
  download: '下载',
  upload: '上传',
  delete: '删除',
  shared: '分享',
}

function avatarUrl(username: string, version = 0): string {
  const params = new URLSearchParams({ v: String(version) })
  // 打包客户端里页面是 https://localhost，跨站 <img> 需要显式 token。
  if (ensureApiBase()) {
    const token = getStoredToken()
    if (token) params.set('token', token)
  }
  return `${ensureApiBase()}/api/get_avatar/${encodeURIComponent(username)}?${params}`
}

export default function PersonalSettingsDrawer({
  open,
  onClose,
  initialTab = 'profile',
  currentPath,
  sitePrefill,
}: {
  open: boolean
  onClose: () => void
  initialTab?: string
  currentPath?: string
  sitePrefill?: string | null
}) {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const username = useAuthStore((state) => state.username)
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState(initialTab)

  useEffect(() => {
    if (open) setActiveTab(initialTab)
  }, [open, initialTab])
  const profileQuery = useQuery({
    queryKey: ['profile', username],
    queryFn: () => fetchProfile(username as string),
    enabled: Boolean(username) && open,
  })
  const webdavQuery = useQuery({
    queryKey: ['myWebdav', username],
    queryFn: getMyWebdav,
    enabled: Boolean(username) && open,
  })
  const quotaQuery = useQuery({
    queryKey: ['quota', username],
    queryFn: getQuota,
    enabled: Boolean(username) && open,
  })

  const profile = profileQuery.data
  const webdav = webdavQuery.data?.webdav
  const quota = quotaQuery.data
  const percent = quota && quota.total > 0 ? Math.min(100, Math.round((quota.used / quota.total) * 100)) : 0

  return (
    <Drawer
      title={t('个人设置')}
      open={open}
      onClose={onClose}
      width={isMobile ? '100%' : 560}
    >
      {!username ? (
        <Alert type="warning" showIcon message={t('请先登录')} />
      ) : profileQuery.isLoading ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}>
          <Spin />
        </div>
      ) : (
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: 'profile',
              label: t('个人资料'),
              children: (
                <ProfilePanel
                  username={username}
                  profile={profile || {}}
                  onSaved={() => {
                    void queryClient.invalidateQueries({ queryKey: ['profile', username] })
                  }}
                />
              ),
            },
            {
              key: 'storage',
              label: t('存储与目录'),
              children: (
                <div>
                  <Typography.Title level={5}>{t('存储配额')}</Typography.Title>
                  {quota ? (
                    <>
                      <Progress percent={percent} showInfo={false} />
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {formatBytes(quota.used)} / {formatBytes(quota.total)}
                      </Typography.Text>
                    </>
                  ) : (
                    <Typography.Text type="secondary">{t('暂时无法读取配额')}</Typography.Text>
                  )}

                  <Divider />
                  <Typography.Title level={5}>{t('我的 WebDAV 目录')}</Typography.Title>
                  {webdavQuery.isLoading ? (
                    <Spin />
                  ) : !webdav ? (
                    <Alert
                      type="info"
                      showIcon
                      message={t('管理员还没有为你配置 WebDAV 目录。')}
                    />
                  ) : (
                    <Space direction="vertical" size={12} style={{ width: '100%' }}>
                      <div>
                        <Typography.Text type="secondary">{t('主目录权限：')}</Typography.Text>
                        {webdav.readonly ? <Tag color="orange">{t('只读')}</Tag> : <Tag color="green">{t('可读写')}</Tag>}
                        <Typography.Text type="secondary" style={{ marginLeft: 12 }}>
                          {t('配额：')}{webdav.disk_quota}
                        </Typography.Text>
                      </div>
                      {Object.keys(webdav.virtual_paths).length === 0 ? (
                        <Typography.Text type="secondary">{t('没有虚拟目录。')}</Typography.Text>
                      ) : (
                        Object.entries(webdav.virtual_paths).map(([name, item]) => (
                          <div
                            key={name}
                            className="dragon-settings-vp"
                            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}
                          >
                            <Typography.Text strong>{name}</Typography.Text>
                            <Space size={4} wrap style={{ marginLeft: 8 }}>
                              {item.readonly && <Tag color="orange">{t('只读')}</Tag>}
                              {item.limits.length === 0 ? (
                                <Tag>{t('无操作权限')}</Tag>
                              ) : (
                                item.limits.map((limit) => (
                                  <Tag key={limit} color="blue">
                                    {t(LIMIT_LABELS[limit] || limit)}
                                  </Tag>
                                ))
                              )}
                            </Space>
                          </div>
                        ))
                      )}
                      <Alert
                        type="info"
                        showIcon
                        message={t('目录映射和权限由 SuperAdmin 配置；需要调整请联系管理员。')}
                      />
                    </Space>
                  )}

                </div>
              ),
            },
            {
              key: 'interface',
              label: (
                <span>
                  <Languages size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
                  {t('界面')}
                </span>
              ),
              children: <InterfacePanel />,
            },
            {
              key: 'site',
              label: (
                <span>
                  <Globe size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
                  {t('网站')}
                </span>
              ),
              children: (
                <SiteSettingsPanel
                  username={username}
                  currentPath={currentPath}
                  prefillSource={sitePrefill}
                />
              ),
            },
            {
              key: 'security',
              label: t('安全'),
              children: <SecurityPanel username={username} />,
            },
          ]}
        />
      )}
    </Drawer>
  )
}

function ProfilePanel({
  username,
  profile,
  onSaved,
}: {
  username: string
  profile: Record<string, unknown>
  onSaved: () => void
}) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const [avatarVersion, setAvatarVersion] = useState(0)

  useEffect(() => {
    form.setFieldsValue({
      nickname: profile.nickname || username,
      description: profile.description || '',
    })
  }, [form, profile, username])

  const save = async () => {
    try {
      const values = await form.validateFields()
      setSaving(true)
      await updateUserProfile(username, {
        nickname: values.nickname,
        description: values.description || '',
      })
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
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 20 }}>
        <Avatar
          size={64}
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
      <Form form={form} layout="vertical" requiredMark={false}>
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
        <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
          {t('保存资料')}
        </Button>
      </Form>
    </div>
  )
}

function SecurityPanel({ username }: { username: string }) {
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const [tokenDays, setTokenDays] = useState(30)
  const [tokenBusy, setTokenBusy] = useState(false)

  const changePassword = async () => {
    try {
      const values = await form.validateFields()
      setSaving(true)
      await changeMyPassword(values.current, values.next)
      form.resetFields()
      message.success(t('密码已修改'))
    } catch (error) {
      if (error instanceof Error) message.error(error.message)
    } finally {
      setSaving(false)
    }
  }

  const generateToken = async () => {
    try {
      setTokenBusy(true)
      const result = await getUserToken(username, tokenDays)
      modal.success({
        title: t('已生成 {{days}} 天令牌', { days: tokenDays }),
        width: 620,
        content: (
          <div style={{ marginTop: 12 }}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
              {t('复制后请妥善保存；之后无法再次查看完整令牌。')}
            </Typography.Paragraph>
            <Typography.Paragraph copyable={{ text: result.access_token }} code style={{ wordBreak: 'break-all' }}>
              {result.access_token}
            </Typography.Paragraph>
          </div>
        ),
      })
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('生成失败'))
    } finally {
      setTokenBusy(false)
    }
  }

  return (
    <div>
      <Typography.Title level={5}>{t('修改密码')}</Typography.Title>
      <Form form={form} layout="vertical" requiredMark={false} style={{ maxWidth: 380 }}>
        <Form.Item
          name="current"
          label={t('当前密码')}
          rules={[{ required: true, message: t('请输入当前密码') }]}
        >
          <Input.Password prefix={<KeyRound size={14} />} autoComplete="current-password" />
        </Form.Item>
        <Form.Item
          name="next"
          label={t('新密码')}
          rules={[{ required: true, message: t('请输入新密码') }]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          name="confirm"
          label={t('确认新密码')}
          dependencies={['next']}
          rules={[
            { required: true, message: t('请再次输入新密码') },
            ({ getFieldValue }) => ({
              validator(_, value) {
                if (!value || getFieldValue('next') === value) return Promise.resolve()
                return Promise.reject(new Error(t('两次输入的密码不一致')))
              },
            }),
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Button type="primary" loading={saving} onClick={() => void changePassword()}>
          {t('修改密码')}
        </Button>
      </Form>

      <Divider />

      <Typography.Title level={5}>{t('生成访问令牌')}</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        {t('令牌等同于长期登录凭证，请只放在可信客户端中。')}
      </Typography.Paragraph>
      <Space>
        <InputNumber
          min={1}
          max={3650}
          value={tokenDays}
          onChange={(value) => setTokenDays(Number(value) || 30)}
          addonAfter={t('天')}
        />
        <Button icon={<Shield size={15} />} loading={tokenBusy} onClick={() => void generateToken()}>
          {t('生成令牌')}
        </Button>
      </Space>
    </div>
  )
}

/** 界面语言与文件打开方式：保存在当前设备（localStorage）。 */
function InterfacePanel() {
  const { t } = useTranslation()
  const language = useUiStore((state) => state.language)
  const setLanguage = useUiStore((state) => state.setLanguage)
  const fileOpenMode = useUiStore((state) => state.fileOpenMode)
  const setFileOpenMode = useUiStore((state) => state.setFileOpenMode)
  const changeLanguage = (value: 'zh' | 'en') => {
    setLanguage(value)
    // 同步到账号，供系统提示词里的“回复用{{language}}”使用。
    void saveAgentPreferences({ language: value }).catch(() => {})
  }
  return (
    <div>
      <Typography.Title level={5}>{t('语言')}</Typography.Title>
      <Space direction="vertical" size={10} style={{ width: '100%', maxWidth: 320 }}>
        <Select
          value={language}
          onChange={changeLanguage}
          options={[
            { value: 'zh', label: t('中文') },
            { value: 'en', label: t('English') },
          ]}
          style={{ width: '100%' }}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('选择界面语言，设置会保存在当前设备。')}
        </Typography.Text>
      </Space>

      <Divider />

      <Typography.Title level={5}>{t('文件打开方式')}</Typography.Title>
      <Space direction="vertical" size={10} style={{ width: '100%', maxWidth: 320 }}>
        <Select<FileOpenMode>
          value={fileOpenMode}
          onChange={setFileOpenMode}
          options={[
            { value: 'auto', label: t('自动（桌面客户端双击，网页单击）') },
            { value: 'single', label: t('单击打开') },
            { value: 'double', label: t('双击打开') },
          ]}
          style={{ width: '100%' }}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('仅影响桌面端网格和列表；手机端始终轻点打开。设置保存在当前设备。')}
        </Typography.Text>
      </Space>
    </div>
  )
}
