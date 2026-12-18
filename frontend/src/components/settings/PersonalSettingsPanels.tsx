import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Avatar,
  Button,
  Divider,
  Form,
  Input,
  Progress,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
  Upload,
} from 'antd'
import { KeyRound, Save } from 'lucide-react'
import { ensureApiBase } from '../../api/http'
import { saveAgentPreferences } from '../../chat/api'
import { getStoredToken } from '../../api/token'
import { getQuota } from '../../api/webdav'
import { useTranslation } from 'react-i18next'
import { useUiStore, type FileOpenMode } from '../../stores/ui'
import { formatBytes } from '../../utils/format'
import {
  changeMyPassword,
  getMyWebdav,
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
  if (ensureApiBase()) {
    const token = getStoredToken()
    if (token) params.set('token', token)
  }
  return `${ensureApiBase()}/api/get_avatar/${encodeURIComponent(username)}?${params}`
}

export function ProfilePanel({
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
      <Form form={form} layout="vertical" requiredMark={false} className="ss-form">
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

export function StoragePanel({
  username,
  active,
}: {
  username: string
  active: boolean
}) {
  const { t } = useTranslation()
  const webdavQuery = useQuery({
    queryKey: ['myWebdav', username],
    queryFn: getMyWebdav,
    enabled: Boolean(username) && active,
  })
  const quotaQuery = useQuery({
    queryKey: ['quota', username],
    queryFn: getQuota,
    enabled: Boolean(username) && active,
  })
  const webdav = webdavQuery.data?.webdav
  const quota = quotaQuery.data
  const percent =
    quota && quota.total > 0 ? Math.min(100, Math.round((quota.used / quota.total) * 100)) : 0

  return (
    <>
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
        <Alert type="info" showIcon message={t('管理员还没有为你配置 WebDAV 目录。')} />
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div>
            <Typography.Text type="secondary">{t('主目录权限：')}</Typography.Text>
            {webdav.readonly ? (
              <Tag color="orange">{t('只读')}</Tag>
            ) : (
              <Tag color="green">{t('可读写')}</Tag>
            )}
            <Typography.Text type="secondary" style={{ marginLeft: 12 }}>
              {t('配额：')}
              {webdav.disk_quota}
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
    </>
  )
}

export function SecurityPanel() {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)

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
    </div>
  )
}

/** 界面语言与文件打开方式：保存在当前设备（localStorage）。 */
export function InterfacePanel() {
  const { t } = useTranslation()
  const language = useUiStore((state) => state.language)
  const setLanguage = useUiStore((state) => state.setLanguage)
  const fileOpenMode = useUiStore((state) => state.fileOpenMode)
  const setFileOpenMode = useUiStore((state) => state.setFileOpenMode)
  const showHiddenFiles = useUiStore((state) => state.showHiddenFiles)
  const setShowHiddenFiles = useUiStore((state) => state.setShowHiddenFiles)
  const changeLanguage = (value: 'zh' | 'en') => {
    setLanguage(value)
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

      <Divider />

      <Typography.Title level={5}>{t('隐藏目录')}</Typography.Title>
      <Space direction="vertical" size={10} style={{ width: '100%', maxWidth: 320 }}>
        <Space size={10}>
          <Switch checked={showHiddenFiles} onChange={setShowHiddenFiles} />
          <Typography.Text>{t('显示隐藏文件和目录')}</Typography.Text>
        </Space>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('默认隐藏以 . 开头的文件和目录；开启后在文件列表和目录树中显示。设置保存在当前设备。')}
        </Typography.Text>
      </Space>
    </div>
  )
}
