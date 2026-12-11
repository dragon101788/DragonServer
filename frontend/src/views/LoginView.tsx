import { useState } from 'react'
import { App as AntdApp, Button, Card, Form, Input, Typography } from 'antd'
import { LockOutlined, UserOutlined } from '@ant-design/icons'
import { useAuthStore } from '../stores/auth'

interface LoginValues {
  username: string
  password: string
}

export default function LoginView() {
  const login = useAuthStore((state) => state.login)
  const { message } = AntdApp.useApp()
  const [loading, setLoading] = useState(false)

  const onFinish = async (values: LoginValues) => {
    setLoading(true)
    try {
      await login(values.username, values.password)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '登录失败')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        background:
          'radial-gradient(circle at 20% 10%, rgba(22,93,255,.12), transparent 40%), radial-gradient(circle at 85% 80%, rgba(54,207,201,.12), transparent 40%), #f5f6f8',
      }}
    >
      <Card style={{ width: '100%', maxWidth: 420, boxShadow: '0 20px 60px rgba(15,23,42,.10)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6 }}>
          <span className="dragon-brand-mark" style={{ width: 38, height: 38, fontSize: 18 }}>
            D
          </span>
          <div>
            <Typography.Title level={3} style={{ margin: 0 }}>
              Dragon 云盘
            </Typography.Title>
            <Typography.Text type="secondary">登录后管理你的文件</Typography.Text>
          </div>
        </div>

        <Form<LoginValues>
          layout="vertical"
          onFinish={onFinish}
          requiredMark={false}
          style={{ marginTop: 22 }}
        >
          <Form.Item
            label="用户名"
            name="username"
            rules={[{ required: true, message: '请输入用户名' }]}
          >
            <Input prefix={<UserOutlined />} autoComplete="username" allowClear />
          </Form.Item>
          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={loading} size="large">
            登录
          </Button>
        </Form>

        <Typography.Paragraph type="secondary" style={{ margin: '18px 0 0', fontSize: 12, textAlign: 'center' }}>
          DragonServer 私有云盘
        </Typography.Paragraph>
      </Card>
    </div>
  )
}
