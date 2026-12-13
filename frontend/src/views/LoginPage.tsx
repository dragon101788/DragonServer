import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import LoginView from './LoginView'
import { useAuthStore } from '../stores/auth'

/** 安卓客户端的云盘登录页：只从「位置 → 云盘」进入，登录后回到云盘根目录。 */
export default function LoginPage() {
  const { t } = useTranslation()
  const token = useAuthStore((state) => state.token)
  const navigate = useNavigate()

  useEffect(() => {
    if (token) navigate('/', { replace: true })
  }, [token, navigate])

  return (
    <LoginView
      onBack={() => navigate('/_device')}
      title={t('登录云盘')}
      subtitle={t('登录后访问你的私有云盘')}
    />
  )
}
