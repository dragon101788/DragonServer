import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, App as AntdApp, Button, Input, Modal, Select, Spin } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { publicBaseUrl } from '../../api/http'
import { Copy } from 'lucide-react'
import type { Entry } from '../../api/types'
import { createShareToken } from '../../api/account'
import { dirname, encodePath } from '../../api/webdav'
import { useAuthStore } from '../../stores/auth'

const EXPIRE_OPTIONS = [
  { value: 60 * 24, label: '1 天' },
  { value: 60 * 24 * 7, label: '7 天' },
  { value: 60 * 24 * 30, label: '30 天' },
  { value: 60 * 24 * 365, label: '1 年' },
]

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  }
}

interface ShareDialogProps {
  entry: Entry
  onClose: () => void
}

export function ShareDialog({ entry, onClose }: ShareDialogProps) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const username = useAuthStore((state) => state.username)
  const [minutes, setMinutes] = useState(60 * 24 * 7)

  const tokenQuery = useQuery({
    queryKey: ['share-token', entry.path, minutes, username],
    queryFn: () => createShareToken(username as string, minutes),
    enabled: Boolean(username),
    retry: 0,
    staleTime: 60_000,
  })

  const link = useMemo(() => {
    if (!tokenQuery.data) return ''
    const path = entry.type === 'directory' ? entry.path : dirname(entry.path)
    const hashPath = `/${encodePath(path)}`
    const preview = entry.type === 'file' ? `?preview=${encodeURIComponent(entry.name)}` : ''
    return `${publicBaseUrl()}?token=${encodeURIComponent(tokenQuery.data)}#${hashPath}${preview}`
  }, [entry, tokenQuery.data])

  const handleCopy = async () => {
    if (!link) return
    if (await copyText(link)) {
      message.success(t('分享链接已复制'))
    } else {
      message.error(t('复制失败，请手动选择链接复制'))
    }
  }

  return (
    <Modal
      open
      title={t('分享「{{name}}」', { name: entry.name })}
      width={560}
      onCancel={onClose}
      footer={[
        <Button key="close" onClick={onClose}>
          {t('关闭')}
        </Button>,
        <Button
          key="copy"
          type="primary"
          icon={<Copy size={15} />}
          disabled={!link}
          onClick={handleCopy}
        >
          {t('复制链接')}
        </Button>,
      ]}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <span style={{ fontSize: 13, color: '#475569' }}>{t('有效期')}</span>
        <Select
          value={minutes}
          onChange={setMinutes}
          style={{ width: 140 }}
          options={EXPIRE_OPTIONS.map((option) => ({
            ...option,
            label: t(option.label),
          }))}
        />
      </div>

      {tokenQuery.isLoading ? (
        <div style={{ padding: 24, textAlign: 'center' }}>
          <Spin />
        </div>
      ) : tokenQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message={t('生成分享链接失败')}
          description={
            tokenQuery.error instanceof Error ? tokenQuery.error.message : String(tokenQuery.error)
          }
        />
      ) : (
        <Input
          readOnly
          value={link}
          onFocus={(event) => event.currentTarget.select()}
          addonAfter={
            <Button type="link" size="small" onClick={handleCopy}>
              {t('复制')}
            </Button>
          }
        />
      )}

      <div className="dragon-share-note">
        {t('链接包含你的访问凭证，任何拿到链接的人都能在有效期内访问这些文件，请勿公开转发。')}
      </div>
    </Modal>
  )
}
