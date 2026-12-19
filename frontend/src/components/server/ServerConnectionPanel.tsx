import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Spin,
  Tag,
} from 'antd'
import {
  Copy,
  Globe,
  Laptop,
  RefreshCw,
  Save,
  Server,
  Smartphone,
  Wifi,
} from 'lucide-react'
import {
  getAdminConnectionInfo,
  getConnectionInfo,
  saveAdminConnectionInfo,
  testCurrentConnection,
  type ServerConnectionInfo,
} from '../../api/connection'
import { publicBaseUrl, serverOrigin } from '../../api/http'
import { useAuthStore } from '../../stores/auth'
import i18n from '../../i18n'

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

interface ClientBridgeInfo {
  kind: 'desktop' | 'android'
  url: string
  defaultUrl: string
  canSave: boolean
}

function readClientBridge(): ClientBridgeInfo | null {
  try {
    const desktop = window.dragonDesktop
    if (desktop && typeof desktop.getServerUrl === 'function') {
      return {
        kind: 'desktop',
        url: desktop.getServerUrl() || '',
        defaultUrl: desktop.getDefaultServerUrl?.() || '',
        canSave: typeof desktop.saveServerUrl === 'function',
      }
    }
    const android = window.DragonAndroid
    if (android && typeof android.getServerUrl === 'function') {
      return {
        kind: 'android',
        url: android.getServerUrl() || '',
        defaultUrl: android.getDefaultServerUrl?.() || '',
        canSave: typeof android.saveServerUrl === 'function',
      }
    }
  } catch {
    /* bridge 不可用时按浏览器模式处理 */
  }
  return null
}

async function writeClientBridge(
  kind: 'desktop' | 'android',
  url: string,
): Promise<{ ok: boolean; serverUrl?: string; error?: string }> {
  if (kind === 'desktop') {
    const desktop = window.dragonDesktop
    if (!desktop?.saveServerUrl) return { ok: false, error: i18n.t('当前客户端不支持修改服务器地址') }
    return desktop.saveServerUrl(url)
  }
  const android = window.DragonAndroid
  if (!android?.saveServerUrl) return { ok: false, error: i18n.t('当前客户端不支持修改服务器地址') }
  const raw = android.saveServerUrl(url)
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as { ok: boolean; serverUrl?: string; error?: string }
    } catch {
      return { ok: false, error: raw || i18n.t('保存失败') }
    }
  }
  return raw as unknown as { ok: boolean; serverUrl?: string; error?: string }
}

interface ParsedServerAddress {
  scheme: 'http' | 'https'
  host: string
  port: number | null
}

function parseServerUrl(raw: string): ParsedServerAddress {
  const fallback: ParsedServerAddress = { scheme: 'https', host: '', port: null }
  const text = String(raw || '').trim()
  if (!text) return fallback
  try {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
    const url = new URL(normalized)
    return {
      scheme: url.protocol === 'http:' ? 'http' : 'https',
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port ? Number(url.port) : null,
    }
  } catch {
    return fallback
  }
}

function buildServerUrl(
  scheme: 'http' | 'https',
  rawHost: string,
  rawPort: number | null,
): string {
  let targetScheme = scheme
  let host = String(rawHost || '').trim()
  let port = rawPort
  if (!host) throw new Error(i18n.t('请输入服务器地址（域名或 IP）'))
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    const schemeMatch = host.match(/^([a-z][a-z0-9+.-]*):\/\//i)
    if (!schemeMatch || !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
      throw new Error(i18n.t('服务器地址只支持 http:// 或 https://'))
    }
    const parsed = parseServerUrl(host)
    targetScheme = parsed.scheme
    host = parsed.host
    if (parsed.port) port = parsed.port
  }
  if (!host || /[\s/?#]/.test(host)) {
    throw new Error(i18n.t('服务器地址只填域名或 IP，不要包含路径、空格或参数'))
  }
  host = host.replace(/^\[|\]$/g, '')
  const hostForUrl = host.includes(':') ? `[${host}]` : host
  const effectivePort = port ?? (targetScheme === 'https' ? 443 : 80)
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new Error(i18n.t('端口必须在 1-65535 之间'))
  }
  const suffix =
    (targetScheme === 'https' && effectivePort === 443) ||
    (targetScheme === 'http' && effectivePort === 80)
      ? ''
      : `:${effectivePort}`
  return `${targetScheme}://${hostForUrl}${suffix}/files/`
}

function CopyButton({
  text,
  label,
  onCopied,
  onFailed,
}: {
  text: string
  label?: string
  onCopied: () => void
  onFailed: () => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      size="small"
      icon={<Copy size={13} />}
      disabled={!text}
      onClick={async () => {
        if (await copyText(text)) onCopied()
        else onFailed()
      }}
    >
      {label ?? t('复制')}
    </Button>
  )
}

export default function ServerConnectionPanel({
  active = true,
  admin = false,
}: {
  active?: boolean
  admin?: boolean
}) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const username = useAuthStore((state) => state.username)
  const [recommendedInput, setRecommendedInput] = useState('')
  const [savingAdmin, setSavingAdmin] = useState(false)
  const [clientBridge, setClientBridge] = useState<ClientBridgeInfo | null>(() =>
    readClientBridge(),
  )
  const [connScheme, setConnScheme] = useState<'http' | 'https'>('https')
  const [connHost, setConnHost] = useState('')
  const [connPort, setConnPort] = useState<number | null>(null)
  const [savingClient, setSavingClient] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)

  const query = useQuery({
    queryKey: ['serverConnection', admin ? 'admin' : 'user', username || ''],
    queryFn: admin ? getAdminConnectionInfo : getConnectionInfo,
    enabled: active && Boolean(username),
  })
  const data: ServerConnectionInfo | undefined = query.data

  useEffect(() => {
    if (!data) return
    setRecommendedInput(data.client_default_url || '')
  }, [data])

  useEffect(() => {
    if (!active) return
    const bridge = readClientBridge()
    setClientBridge(bridge)
    const initialUrl = bridge?.url || bridge?.defaultUrl || serverOrigin()
    const parsed = parseServerUrl(initialUrl)
    setConnScheme(parsed.scheme)
    setConnHost(parsed.host)
    setConnPort(parsed.port)
  }, [active])

  const copyOk = () => message.success(t('已复制到剪贴板'))
  const copyFail = () => message.error(t('复制失败，请手动选择复制'))

  let targetPreview = ''
  let targetError = ''
  try {
    targetPreview = buildServerUrl(connScheme, connHost, connPort)
  } catch (error) {
    targetError = error instanceof Error ? error.message : t('地址格式不正确')
  }

  const restoreDefaultAddress = () => {
    const fallback =
      clientBridge?.defaultUrl ||
      data?.effective_client_url ||
      data?.auto_client_url ||
      ''
    if (!fallback) {
      message.info(t('没有可用的默认地址'))
      return
    }
    const parsed = parseServerUrl(fallback)
    if (!parsed.host) {
      message.error(t('默认地址格式不正确'))
      return
    }
    setConnScheme(parsed.scheme)
    setConnHost(parsed.host)
    setConnPort(parsed.port)
  }

  const connectToServer = async () => {
    let target = ''
    try {
      target = buildServerUrl(connScheme, connHost, connPort)
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('地址格式不正确'))
      return
    }
    if (clientBridge) {
      if (!clientBridge.canSave) {
        message.error(t('当前客户端不支持修改服务器地址'))
        return
      }
      setSavingClient(true)
      try {
        const result = await writeClientBridge(clientBridge.kind, target)
        if (!result?.ok) {
          message.error(result?.error || t('保存失败'))
          return
        }
        const savedUrl = result.serverUrl || target
        setClientBridge({ ...clientBridge, url: savedUrl })
        message.success(t('客户端服务器地址已保存，正在重新连接…'))
      } catch (error) {
        message.error(error instanceof Error ? error.message : t('保存失败'))
      } finally {
        setSavingClient(false)
      }
      return
    }
    message.success(t('正在连接 {{target}}', { target }))
    window.location.assign(target)
  }

  const saveAdmin = async () => {
    setSavingAdmin(true)
    try {
      await saveAdminConnectionInfo({ client_default_url: recommendedInput.trim() })
      message.success(t('服务器连接设置已保存'))
      await query.refetch()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingAdmin(false)
    }
  }

  const testConnection = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const latency = await testCurrentConnection()
      setTestResult({ ok: true, text: t('当前服务器连接正常（{{latency}} ms）', { latency }) })
      message.success(t('连接正常'))
    } catch (error) {
      const text = error instanceof Error ? error.message : t('连接失败')
      setTestResult({ ok: false, text: t('连接失败：{{error}}', { error: text }) })
      message.error(t('连接失败：{{error}}', { error: text }))
    } finally {
      setTesting(false)
    }
  }

  const modelInput: ServerConnectionInfo = data || {
    host: '',
    domain: '',
    public_scheme: 'https',
    public_port: 0,
    http_port: 8800,
    https_port: 8900,
    supervisor_port: 8804,
    http_url: '',
    https_url: '',
    public_url: '',
    supervisor_url: '',
    auto_client_url: '',
    client_default_url: '',
    effective_client_url: '',
    config_exists: false,
    config_writable: false,
  }
  const currentUrl = publicBaseUrl()
  const currentOrigin = serverOrigin()

  if (query.isLoading) {
    return (
      <div className="ss-panel">
        <div className="ss-center">
          <Spin />
        </div>
      </div>
    )
  }

  if (query.isError) {
    return (
      <div className="ss-panel">
        <Alert
          type="error"
          showIcon
          message={t('读取服务器连接信息失败')}
          description={query.error instanceof Error ? query.error.message : t('请检查后端服务')}
          action={<Button onClick={() => void query.refetch()}>{t('重试')}</Button>}
        />
      </div>
    )
  }

  return (
    <div className="ss-panel">
      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">
            <Server size={14} /> {t('当前访问地址')}
          </span>
          <div className="ss-card-value">
            <Tag color="green">{t('连接中')}</Tag>
          </div>
          <span className="ss-card-hint">{t('页面地址：{{url}}', { url: currentUrl })}</span>
          <span className="ss-card-hint">{t('API 根地址：{{url}}', { url: currentOrigin })}</span>
          <Space size={6} style={{ marginTop: 4 }}>
            <CopyButton text={currentUrl} onCopied={copyOk} onFailed={copyFail} />
            <Button
              size="small"
              icon={<Wifi size={13} />}
              loading={testing}
              onClick={() => void testConnection()}
            >
              {t('测试连接')}
            </Button>
          </Space>
        </div>

        <div className="ss-card">
          <span className="ss-card-label">
            <Globe size={14} /> {t('公网访问地址')}
          </span>
          <div className="ss-card-value">
            {modelInput.domain ? <code>{modelInput.domain}</code> : <Tag>{t('未配置域名')}</Tag>}
          </div>
          <span className="ss-card-hint">{modelInput.public_url || '—'}</span>
          <Space size={6} style={{ marginTop: 4 }}>
            <CopyButton
              text={modelInput.public_url}
              onCopied={copyOk}
              onFailed={copyFail}
            />
          </Space>
        </div>

        <div className="ss-card">
          <span className="ss-card-label">{t('局域网 / 本机入口')}</span>
          <span className="ss-card-hint">HTTP：{modelInput.http_url}</span>
          <span className="ss-card-hint">HTTPS：{modelInput.https_url}</span>
          <Space size={6} style={{ marginTop: 4 }} wrap>
            <CopyButton
              text={modelInput.http_url}
              label={t('复制 HTTP')}
              onCopied={copyOk}
              onFailed={copyFail}
            />
            <CopyButton
              text={modelInput.https_url}
              label={t('复制 HTTPS')}
              onCopied={copyOk}
              onFailed={copyFail}
            />
          </Space>
        </div>
      </div>

      <div className="ss-cards">
        <div className="ss-card">
          <span className="ss-card-label">{t('端口')}</span>
          <span className="ss-card-hint">HTTP: {modelInput.http_port}</span>
          <span className="ss-card-hint">HTTPS: {modelInput.https_port}</span>
          <span className="ss-card-hint">{t('监管服务 8804：{{port}}', { port: modelInput.supervisor_port })}</span>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('推荐客户端连接地址')}</span>
          <div className="ss-card-value">
            <code>{modelInput.effective_client_url || '—'}</code>
          </div>
          <span className="ss-card-hint">
            {modelInput.client_default_url
              ? t('已自定义服务器推荐地址')
              : t('自动使用公网访问地址')}
          </span>
          <Space size={6} style={{ marginTop: 4 }}>
            <CopyButton
              text={modelInput.effective_client_url}
              onCopied={copyOk}
              onFailed={copyFail}
            />
          </Space>
        </div>
        <div className="ss-card">
          <span className="ss-card-label">{t('监管服务')}</span>
          <span className="ss-card-hint">{modelInput.supervisor_url}</span>
          <Space size={6} style={{ marginTop: 4 }}>
            <CopyButton
              text={modelInput.supervisor_url}
              onCopied={copyOk}
              onFailed={copyFail}
            />
          </Space>
        </div>
      </div>

      {testResult && (
        <Alert
          showIcon
          type={testResult.ok ? 'success' : 'error'}
          message={testResult.text}
        />
      )}

      <Divider titlePlacement="start" plain>
        {t('服务器地址与端口')}
      </Divider>

      <div className="ss-card" style={{ marginBottom: 12 }}>
        <span className="ss-card-label">
          {clientBridge ? (
            clientBridge.kind === 'desktop' ? <Laptop size={14} /> : <Smartphone size={14} />
          ) : (
            <Globe size={14} />
          )}
          {clientBridge
            ? clientBridge.kind === 'desktop'
              ? t('桌面客户端')
              : t('Android 客户端')
            : t('浏览器访问')}
        </span>
        <span className="ss-card-hint">
          {t('当前连接地址：{{url}}', { url: clientBridge?.url || currentUrl })}
        </span>
        {clientBridge?.defaultUrl && (
          <span className="ss-card-hint">{t('默认地址：{{url}}', { url: clientBridge.defaultUrl })}</span>
        )}
      </div>

      <Form layout="vertical" requiredMark={false} className="ss-form">
        <Space wrap size={12} align="start" style={{ width: '100%' }}>
          <Form.Item label={t('协议')}>
            <Select
              id="conn-scheme"
              value={connScheme}
              style={{ width: 120 }}
              options={[
                { value: 'https', label: 'https' },
                { value: 'http', label: 'http' },
              ]}
              onChange={(value) => setConnScheme(value)}
            />
          </Form.Item>
          <Form.Item label={t('服务器地址')}>
            <Input
              id="conn-host"
              value={connHost}
              style={{ width: 260 }}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('dragon101788.top 或 192.168.1.10')}
              onChange={(event) => setConnHost(event.target.value)}
            />
          </Form.Item>
          <Form.Item label={t('端口')}>
            <InputNumber
              id="conn-port"
              min={1}
              max={65535}
              value={connPort}
              placeholder={connScheme === 'https' ? '443' : '80'}
              onChange={(value) => setConnPort(value)}
            />
          </Form.Item>
        </Space>
        <div className="hint" style={{ marginBottom: 10 }}>
          {t('目标地址：')}<code>{targetPreview || '—'}</code>
          {targetError && (
            <span style={{ color: '#dc2626' }}> · {targetError}</span>
          )}
        </div>
        <Space wrap>
          <Button
            type="primary"
            icon={<Save size={15} />}
            loading={savingClient}
            disabled={Boolean(targetError)}
            onClick={() => void connectToServer()}
          >
            {clientBridge ? t('保存并重连') : t('前往连接')}
          </Button>
          <Button icon={<RefreshCw size={14} />} onClick={restoreDefaultAddress}>
            {t('恢复默认')}
          </Button>
        </Space>
      </Form>

      <Alert
        type="info"
        showIcon
        style={{ marginTop: 12 }}
        message={
          clientBridge
            ? t('修改后会保存到本机客户端并自动重新连接；可用于连接朋友部署的不同域名/端口服务器。')
            : t('在浏览器中修改后会跳转到目标服务器地址并重新登录；可用于连接朋友部署的不同域名/端口服务器。桌面/Android 客户端内修改会保存本机地址并自动重连。')
        }
      />

      {admin && (
        <>
          <Divider titlePlacement="start" plain>
            {t('服务器推荐连接地址（SuperAdmin）')}
          </Divider>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={t('这里保存的是服务器推荐的客户端连接地址，用于在连接设置中展示和复制；留空则自动使用上面的公网访问地址。客户端本机地址仍以客户端自己的设置为准。')}
          />
          <Form layout="vertical" requiredMark={false} className="ss-form">
            <Form.Item label={t('推荐客户端连接地址')}>
              <Input
                value={recommendedInput}
                autoComplete="off"
                spellCheck={false}
                placeholder={modelInput.auto_client_url || t('留空自动使用公网访问地址')}
                onChange={(event) => setRecommendedInput(event.target.value)}
              />
            </Form.Item>
            <Space wrap>
              <Button
                type="primary"
                icon={<Save size={15} />}
                loading={savingAdmin}
                onClick={() => void saveAdmin()}
              >
                {t('保存服务器连接设置')}
              </Button>
              <Button icon={<RefreshCw size={14} />} onClick={() => void query.refetch()}>
                {t('刷新')}
              </Button>
            </Space>
          </Form>
        </>
      )}
    </div>
  )
}
