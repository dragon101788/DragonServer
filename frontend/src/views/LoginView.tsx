import { useState } from 'react'
import { App as AntdApp, Button, Card, Form, Input, Typography } from 'antd'
import { LockOutlined, UserOutlined } from '@ant-design/icons'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '../stores/auth'

interface LoginValues {
  username: string
  password: string
}

interface LoginViewProps {
  onBack?: () => void
  title?: string
  subtitle?: string
}

export default function LoginView({
  onBack,
  title,
  subtitle,
}: LoginViewProps) {
  const { t } = useTranslation()
  const login = useAuthStore((state) => state.login)
  const { message } = AntdApp.useApp()
  const [loading, setLoading] = useState(false)
  const titleText = title || t('Dragon 云盘')
  const subtitleText = subtitle || t('登录后管理你的文件')

  const onFinish = async (values: LoginValues) => {
    setLoading(true)
    try {
      await login(values.username, values.password)
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('登录失败'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="dragon-login"
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <Card style={{ width: '100%', maxWidth: 420, boxShadow: '0 20px 60px rgba(15,23,42,.10)' }}>
        {onBack && (
          <Button
            type="text"
            size="small"
            icon={<ArrowLeft size={16} />}
            onClick={onBack}
            style={{ marginLeft: -8, marginBottom: 10 }}
          >
            {t('返回文件')}
          </Button>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6 }}>
          <span className="dragon-brand-mark" style={{ width: 38, height: 38, fontSize: 18 }}>
            D
          </span>
          <div>
            <Typography.Title level={3} style={{ margin: 0 }}>
              {titleText}
            </Typography.Title>
            <Typography.Text type="secondary">{subtitleText}</Typography.Text>
          </div>
        </div>

        <Form<LoginValues>
          layout="vertical"
          onFinish={onFinish}
          requiredMark={false}
          style={{ marginTop: 22 }}
        >
          <Form.Item
            label={t('用户名')}
            name="username"
            rules={[{ required: true, message: t('请输入用户名') }]}
          >
            <Input prefix={<UserOutlined />} autoComplete="username" allowClear />
          </Form.Item>
          <Form.Item
            label={t('密码')}
            name="password"
            rules={[{ required: true, message: t('请输入密码') }]}
          >
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={loading} size="large">
            {t('登录')}
          </Button>
        </Form>

        <Typography.Paragraph type="secondary" style={{ margin: '18px 0 0', fontSize: 12, textAlign: 'center' }}>
          {t('DragonServer 私有云盘')}
        </Typography.Paragraph>
      </Card>
    </div>
  )
}
