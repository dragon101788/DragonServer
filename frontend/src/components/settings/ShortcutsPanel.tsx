import { useEffect, useState } from 'react'
import { Typography } from 'antd'
import { useTranslation } from 'react-i18next'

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

/** 设置里的快捷键一览：桌面客户端与浏览器端共用。 */
export default function ShortcutsPanel() {
  const { t } = useTranslation()
  const [globalShortcut, setGlobalShortcut] = useState('Ctrl+Alt+E')

  useEffect(() => {
    const bridge = window.dragonDesktop
    if (!bridge?.getClientSettings) return
    let canceled = false
    void bridge
      .getClientSettings()
      .then((state) => {
        if (!canceled && state.globalShortcut) setGlobalShortcut(state.globalShortcut)
      })
      .catch(() => {
        /* 读取失败时保留默认组合键 */
      })
    return () => {
      canceled = true
    }
  }, [])

  return (
    <div className="dragon-desktop-settings" style={{ maxWidth: 560 }}>
      <Typography.Title level={5}>{t('快捷键一览')}</Typography.Title>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('全局快捷键可在桌面客户端的「桌面客户端」设置中修改。')}
      </Typography.Text>
      <div className="dragon-shortcut-list" style={{ marginTop: 14 }}>
        {shortcutGroups(globalShortcut).map((group) => (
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
