import { useCallback, useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Divider,
  Input,
  Space,
  Spin,
  Switch,
  Typography,
} from 'antd'
import { Keyboard, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type {
  DragonClientSettingsPatch,
  DragonClientSettingsState,
} from '../../types/desktop'

const NAMED_KEYS: Record<string, string> = {
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
}

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
])

function keyFromEvent(event: ReactKeyboardEvent<HTMLInputElement>): string {
  const code = event.code || ''
  let match = /^Key([A-Z])$/.exec(code)
  if (match) return match[1]
  match = /^Digit([0-9])$/.exec(code)
  if (match) return match[1]
  match = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code)
  if (match) return `F${match[1]}`
  if (NAMED_KEYS[code]) return NAMED_KEYS[code]
  return ''
}

function isModifierOnly(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  if (MODIFIER_CODES.has(event.code)) return true
  return ['Control', 'Alt', 'Shift', 'Meta', 'OS'].includes(event.key)
}

export default function DesktopClientPanel({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [settings, setSettings] = useState<DragonClientSettingsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    const bridge = window.dragonDesktop
    if (!bridge?.getClientSettings) {
      setLoadError(t('当前客户端不支持这些设置'))
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError('')
    try {
      const result = await bridge.getClientSettings()
      if (!result?.ok) {
        setLoadError(result?.error || t('读取设置失败'))
        return
      }
      setSettings(result)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (!active) return
    void load()
  }, [active, load])

  const applyPatch = useCallback(
    async (patch: DragonClientSettingsPatch, successMessage?: string) => {
      const bridge = window.dragonDesktop
      if (!bridge?.saveClientSettings) {
        message.error(t('当前客户端不支持这些设置'))
        return false
      }
      setBusy(true)
      try {
        const result = await bridge.saveClientSettings(patch)
        if (!result?.ok) {
          message.error(result?.error || t('保存失败'))
          return false
        }
        setSettings(result)
        if (successMessage) message.success(successMessage)
        return true
      } catch (error) {
        message.error(error instanceof Error ? error.message : String(error))
        return false
      } finally {
        setBusy(false)
        setRecording(false)
      }
    },
    [message, t],
  )

  if (loading && !settings) {
    return (
      <div className="ss-panel">
        <div className="ss-center">
          <Spin />
        </div>
      </div>
    )
  }

  if (loadError && !settings) {
    return (
      <div className="ss-panel">
        <Alert
          type="error"
          showIcon
          message={t('读取桌面客户端设置失败')}
          description={loadError}
          action={<Button onClick={() => void load()}>{t('重试')}</Button>}
        />
      </div>
    )
  }

  if (!settings) {
    return (
      <div className="ss-panel">
        <Alert type="warning" showIcon message={t('当前客户端不支持这些设置')} />
      </div>
    )
  }

  const startupSupported = settings.startupSupported !== false
  const shortcutEnabled = Boolean(settings.globalShortcutEnabled)
  const defaultShortcut = settings.defaultGlobalShortcut || 'Ctrl+Alt+E'
  const shortcutValue = settings.globalShortcut || defaultShortcut
  const shortcutActive =
    shortcutEnabled && Boolean(settings.shortcutRegistered) && !settings.shortcutError

  const toggleStartup = async (checked: boolean) => {
    await applyPatch(
      { launchAtStartup: checked },
      checked ? t('已开启开机自动启动') : t('已关闭开机自动启动'),
    )
  }

  const toggleShortcut = async (checked: boolean) => {
    await applyPatch(
      { globalShortcutEnabled: checked },
      checked ? t('已启用全局快捷键') : t('已关闭全局快捷键'),
    )
  }

  const resetShortcut = async () => {
    await applyPatch(
      { globalShortcut: defaultShortcut, globalShortcutEnabled: true },
      t('已恢复默认快捷键 {{shortcut}}', { shortcut: defaultShortcut }),
    )
  }

  const startRecording = () => {
    if (!shortcutEnabled || busy) return
    setNotice('')
    setRecording(true)
  }

  const onRecorderKeyDown = async (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ) => {
    if (!recording) return
    event.preventDefault()
    event.stopPropagation()
    if (isModifierOnly(event)) return
    if (
      event.key === 'Escape' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.metaKey
    ) {
      setRecording(false)
      setNotice('')
      return
    }
    const key = keyFromEvent(event)
    if (!key) {
      setNotice(t('不支持该按键，请使用字母、数字、F1-F24 或方向键。'))
      return
    }
    const modifiers: string[] = []
    if (event.ctrlKey) modifiers.push('Ctrl')
    if (event.altKey) modifiers.push('Alt')
    if (event.shiftKey) modifiers.push('Shift')
    if (event.metaKey) modifiers.push('Super')
    if (!modifiers.length) {
      setNotice(t('快捷键需要至少一个修饰键（Ctrl/Alt/Shift）。'))
      return
    }
    const shortcut = [...modifiers, key].join('+')
    setRecording(false)
    setNotice('')
    await applyPatch(
      { globalShortcut: shortcut },
      t('全局快捷键已更新为 {{shortcut}}', { shortcut }),
    )
  }

  return (
    <div className="dragon-desktop-settings" style={{ maxWidth: 560 }}>
      <Typography.Title level={5}>{t('开机启动')}</Typography.Title>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <Switch
          checked={Boolean(settings.launchAtStartup)}
          loading={busy}
          disabled={!startupSupported}
          onChange={(checked) => void toggleStartup(checked)}
          aria-label={t('开机启动')}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {startupSupported
            ? t('登录 Windows 后自动启动 DragonClient。')
            : t('当前运行方式不支持设置开机启动（仅打包后的客户端可用）。')}
        </Typography.Text>
      </div>

      <Divider />
      <Typography.Title level={5}>{t('全局快捷键')}</Typography.Title>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <Switch
          checked={shortcutEnabled}
          loading={busy}
          onChange={(checked) => void toggleShortcut(checked)}
          aria-label={t('启用全局快捷键')}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('在任意窗口按下该快捷键即可快速显示并聚焦 DragonClient 窗口；窗口已在最前面时再按一次会关闭到系统托盘。')}
        </Typography.Text>
      </div>
      <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 14 }}>
        <Typography.Text style={{ fontSize: 13 }}>{t('全局快捷键')}</Typography.Text>
        <div style={{ display: 'flex', gap: 8 }}>
          <Input
            readOnly
            value={
              recording ? t('按下组合键…') : shortcutValue
            }
            disabled={!shortcutEnabled || busy}
            prefix={<Keyboard size={14} />}
            onFocus={startRecording}
            onClick={startRecording}
            onBlur={() => setRecording(false)}
            onKeyDown={(event) => void onRecorderKeyDown(event)}
            style={{
              flex: 1,
              cursor: shortcutEnabled ? 'pointer' : 'not-allowed',
              borderColor: recording ? '#3370ff' : undefined,
              boxShadow: recording
                ? '0 0 0 2px rgba(51, 112, 255, 0.15)'
                : undefined,
            }}
            aria-label={t('全局快捷键')}
          />
          <Button
            icon={<RotateCcw size={14} />}
            disabled={!shortcutEnabled || busy}
            onClick={() => void resetShortcut()}
          >
            {t('恢复默认')}
          </Button>
        </div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('点击输入框后按下组合键（例如 Ctrl+Alt+E）；按 Esc 取消录制，默认 {{shortcut}}。', {
            shortcut: defaultShortcut,
          })}
        </Typography.Text>
        {notice && <Alert type="warning" showIcon message={notice} />}
        {shortcutEnabled && !shortcutActive && (
          <Alert
            type="warning"
            showIcon
            message={
              settings.shortcutError ||
              t('全局快捷键未生效，请更换其他组合键。')
            }
          />
        )}
        {shortcutActive && (
          <Typography.Text type="success" style={{ fontSize: 12 }}>
            {t('当前快捷键已生效：{{shortcut}}', { shortcut: shortcutValue })}
          </Typography.Text>
        )}
      </Space>

      <Divider />
      <Typography.Title level={5}>{t('快捷键一览')}</Typography.Title>
      <div className="dragon-shortcut-list">
        {shortcutGroups(shortcutValue).map((group) => (
          <div key={group.title} className="dragon-shortcut-group">
            <div className="dragon-shortcut-group-title">{t(group.title)}</div>
            {group.items.map(([keys, desc]) => (
              <div key={keys + desc} className="dragon-shortcut-row">
                <span className="dragon-shortcut-keys">
                  {keys.split(' / ').map((combo, index) => (
                    <span key={combo} className="dragon-shortcut-combo">
                      {index > 0 && <span className="dragon-shortcut-slash">/</span>}
                      {combo.split('+').map((part, partIndex) => (
                        <span key={partIndex} className="dragon-shortcut-keywrap">
                          {partIndex > 0 && <span className="dragon-shortcut-plus">+</span>}
                          <kbd className="dragon-shortcut-kbd">{part}</kbd>
                        </span>
                      ))}
                    </span>
                  ))}
                </span>
                <span className="dragon-shortcut-desc">{t(desc)}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

function shortcutGroups(globalShortcut: string): {
  title: string
  items: [string, string][]
}[] {
  return [
  {
    title: '文件管理',
    items: [
      ['Ctrl+F', '搜索当前目录'],
      ['Ctrl+B', '显示 / 隐藏目录树'],
      ['Ctrl+滚轮', '切换文件视图（列表 / 网格 / 照片墙）'],
      ['Alt+1 / Alt+2 / Alt+3', '切换列表 / 网格 / 照片墙视图'],
      ['F5', '刷新当前目录'],
      ['Alt+↑', '返回上级目录'],
      ['↑ / ↓ / ← / → / Home / End', '在列表或网格中选择文件'],
      ['Shift+方向键', '范围多选'],
      ['Enter', '打开选中项'],
      ['F2', '重命名'],
      ['Delete', '删除选中项'],
      ['Ctrl+C / Ctrl+X / Ctrl+V', '复制 / 剪切 / 粘贴'],
      ['Ctrl+A', '全选'],
      ['Esc', '关闭菜单 / 取消选中 / 退出搜索'],
      ['Backspace', '返回上级目录'],
    ],
  },
  {
    title: '桌面客户端',
    items: [
      [globalShortcut, '显示 / 聚焦 DragonClient 窗口，再按一次隐藏到托盘'],
      ['Ctrl+,', '打开客户端设置'],
    ],
  },
  {
    title: '媒体播放',
    items: [
      ['Space', '播放 / 暂停'],
      ['← / →', '快退 / 快进 5 秒'],
      ['Esc', '关闭播放列表或最小化播放器'],
    ],
  },
  ]
}
