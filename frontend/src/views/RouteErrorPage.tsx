import { useEffect } from 'react'
import { Button, Result, Typography } from 'antd'
import { isRouteErrorResponse, useRouteError } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

/**
 * 路由级异常兜底：用友好页面替代 React Router 的开发者报错页。
 * 浏览器翻译插件、脚本改 DOM 等情况会让 React 提交阶段抛错，
 * 这类错误刷新后通常即可恢复。
 */
export default function RouteErrorPage() {
  const { t } = useTranslation()
  const error = useRouteError()
  const detail = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : String(error ?? t('未知错误'))

  useEffect(() => {
    // 方便在开发者工具控制台里看到完整堆栈定位渲染异常。
    console.error('[Dragon] 界面异常:', error)
  }, [error])

  return (
    <div className="dragon-route-error" style={{ padding: '48px 16px' }}>
      <Result
        status="error"
        title={t('界面遇到异常')}
        subTitle={t('页面渲染出现异常，通常重新加载后即可恢复。')}
        extra={[
          <Button type="primary" key="reload" onClick={() => window.location.reload()}>
            {t('重新加载')}
          </Button>,
          <Button
            key="home"
            onClick={() => {
              window.location.hash = '#/'
            }}
          >
            {t('返回云盘')}
          </Button>,
        ]}
      />
      <Typography.Paragraph
        type="secondary"
        copyable={{ text: detail }}
        style={{ maxWidth: 720, margin: '0 auto', wordBreak: 'break-all' }}
      >
        {detail}
      </Typography.Paragraph>
    </div>
  )
}
