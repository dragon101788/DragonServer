import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Alert, App as AntdApp, Button, Divider, Space, Spin, Switch, Typography } from 'antd'
import { Save } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { getAgentPreferences, saveAgentPreferences, type AgentPreferences } from '../../chat/api'

const DEFAULT_CAPS: AgentPreferences['client_ai_caps'] = {
  diagnose: true,
  files: true,
  command: true,
  registry: true,
  admin: true,
}

const DEFAULT_PERMISSIONS: NonNullable<AgentPreferences['ai_permissions']> = {
  server_ai: true,
  local_ai: true,
  p2p_ai: true,
}

function ToggleRow({
  title,
  description,
  checked,
  disabled,
  lockedHint,
  onChange,
}: {
  title: string
  description: string
  checked: boolean
  disabled?: boolean
  lockedHint?: string
  onChange?: (checked: boolean) => void
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 16,
      }}
    >
      <div style={{ minWidth: 0 }}>
        <Typography.Text strong>{title}</Typography.Text>
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {description}
          </Typography.Text>
        </div>
        {disabled && lockedHint && (
          <div>
            <Typography.Text type="warning" style={{ fontSize: 12 }}>
              {lockedHint}
            </Typography.Text>
          </div>
        )}
      </div>
      <Switch checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  )
}

export default function AiCapabilityPanel({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [serverAi, setServerAi] = useState(true)
  const [localAi, setLocalAi] = useState(false)
  const [p2pAi, setP2pAi] = useState(false)
  const [caps, setCaps] = useState<AgentPreferences['client_ai_caps']>(DEFAULT_CAPS)
  const [permissions, setPermissions] = useState(DEFAULT_PERMISSIONS)
  const [saving, setSaving] = useState(false)

  const query = useQuery({
    queryKey: ['agentPreferences', 'ai-capability'],
    queryFn: getAgentPreferences,
    enabled: active,
  })

  useEffect(() => {
    const value = query.data
    if (!value) return
    setServerAi(Boolean(value.server_ai))
    setLocalAi(Boolean(value.local_ai))
    setP2pAi(Boolean(value.p2p_ai))
    setCaps(value.client_ai_caps ? { ...DEFAULT_CAPS, ...value.client_ai_caps } : DEFAULT_CAPS)
    setPermissions({ ...DEFAULT_PERMISSIONS, ...(value.ai_permissions || {}) })
  }, [query.data])

  const save = async () => {
    setSaving(true)
    try {
      const saved = await saveAgentPreferences({
        server_ai: serverAi,
        local_ai: localAi,
        p2p_ai: p2pAi,
        client_ai_caps: caps,
      })
      setServerAi(Boolean(saved.server_ai))
      setLocalAi(Boolean(saved.local_ai))
      setP2pAi(Boolean(saved.p2p_ai))
      if (saved.client_ai_caps) setCaps({ ...DEFAULT_CAPS, ...saved.client_ai_caps })
      setPermissions({ ...DEFAULT_PERMISSIONS, ...(saved.ai_permissions || {}) })
      message.success(t('AI 能力设置已保存'))
    } catch (error) {
      message.error(
        error instanceof Error
          ? error.message
          : t('保存失败'),
      )
    } finally {
      setSaving(false)
    }
  }

  if (query.isLoading) {
    return (
      <div className="ss-center">
        <Spin />
      </div>
    )
  }

  return (
    <div style={{ maxWidth: 640 }}>
      <Typography.Title level={5}>{t('AI 能力与工作位置')}</Typography.Title>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t(
            '分别控制在服务器、当前电脑以及通过 P2P 控制同账号其他设备上的 AI 能力；SuperAdmin 在用户管理里的授权是上限。',
          )}
        </Typography.Text>

        <ToggleRow
          title={t('服务器 AI')}
          description={t('允许 AI 使用服务器端工具（服务器主机 / 云盘文件）。')}
          checked={serverAi}
          disabled={!permissions.server_ai}
          lockedHint={t('管理员未授权该能力，请联系 SuperAdmin。')}
          onChange={setServerAi}
        />
        <ToggleRow
          title={t('本地 AI（仅当前电脑）')}
          description={t(
            '允许 AI 只操作当前这台电脑客户端，不能控制同账号的其他设备。需要在电脑客户端中对话。',
          )}
          checked={localAi}
          disabled={!permissions.local_ai}
          lockedHint={t('管理员未授权该能力，请联系 SuperAdmin。')}
          onChange={setLocalAi}
        />
        <ToggleRow
          title={t('客户端 AI（P2P）')}
          description={t(
            '允许 AI 通过 P2P 指令同账号的其他在线设备干活（例如手机发指令让家里电脑执行）。',
          )}
          checked={p2pAi}
          disabled={!permissions.p2p_ai}
          lockedHint={t('管理员未授权该能力，请联系 SuperAdmin。')}
          onChange={setP2pAi}
        />

        <Divider style={{ margin: '4px 0' }} />
        <Typography.Title level={5} style={{ margin: 0 }}>
          {t('客户端 AI 能力')}
        </Typography.Title>
        <ToggleRow
          title={t('只读诊断')}
          description={t(
            '系统信息、磁盘空间、列目录、搜索文件、大文件与可清理项扫描、读取文本。',
          )}
          checked={Boolean(caps.diagnose)}
          disabled={!permissions.local_ai && !permissions.p2p_ai}
          lockedHint={t('管理员未授权本地 AI 或客户端 AI（P2P）。')}
          onChange={(checked) => setCaps((prev) => ({ ...prev, diagnose: checked }))}
        />
        <ToggleRow
          title={t('文件操作')}
          description={t('写入、编辑、移动、复制、删除（默认进回收站）与在资源管理器中显示。操作会经过审批。')}
          checked={Boolean(caps.files)}
          disabled={!permissions.local_ai && !permissions.p2p_ai}
          lockedHint={t('管理员未授权本地 AI 或客户端 AI（P2P）。')}
          onChange={(checked) => setCaps((prev) => ({ ...prev, files: checked }))}
        />
        <ToggleRow
          title={t('命令与脚本')}
          description={t('在客户端执行 cmd / PowerShell 命令与临时脚本（PowerShell / 批处理 / Python）。操作会经过审批。')}
          checked={Boolean(caps.command)}
          disabled={!permissions.local_ai && !permissions.p2p_ai}
          lockedHint={t('管理员未授权本地 AI 或客户端 AI（P2P）。')}
          onChange={(checked) => setCaps((prev) => ({ ...prev, command: checked }))}
        />
        <ToggleRow
          title={t('注册表与系统设置')}
          description={t('读取、写入、删除注册表（修改前自动备份 .reg，敏感系统键拒绝操作）。')}
          checked={Boolean(caps.registry)}
          disabled={!permissions.local_ai && !permissions.p2p_ai}
          lockedHint={t('管理员未授权本地 AI 或客户端 AI（P2P）。')}
          onChange={(checked) => setCaps((prev) => ({ ...prev, registry: checked }))}
        />
        <ToggleRow
          title={t('管理员权限')}
          description={t('在客户端弹出 UAC 确认后以管理员权限执行 PowerShell 脚本。')}
          checked={Boolean(caps.admin)}
          disabled={!permissions.local_ai && !permissions.p2p_ai}
          lockedHint={t('管理员未授权本地 AI 或客户端 AI（P2P）。')}
          onChange={(checked) => setCaps((prev) => ({ ...prev, admin: checked }))}
        />

        {!permissions.server_ai && !permissions.local_ai && !permissions.p2p_ai && (
          <Alert
            type="warning"
            showIcon
            message={t('管理员尚未授予你任何 AI 能力，请联系 SuperAdmin。')}
          />
        )}

        <div>
          <Button type="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()}>
            {t('保存 AI 能力设置')}
          </Button>
        </div>
      </Space>
    </div>
  )
}
