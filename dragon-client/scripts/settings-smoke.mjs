import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const settings = require('../settings.js')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

check(
  '默认地址',
  settings.normalizeUrl(settings.DEFAULT_URL) === settings.DEFAULT_URL,
  settings.DEFAULT_URL,
)
check(
  'HTTP 地址可用',
  settings.normalizeUrl('http://192.168.1.10:8900') === 'http://192.168.1.10:8900/',
)
check(
  '无协议默认 HTTP',
  settings.normalizeUrl('192.168.1.10:8900/files') === 'http://192.168.1.10:8900/files/',
)
check(
  '保留 HTTPS 与路径',
  settings.normalizeUrl('https://example.com:8443/files') === 'https://example.com:8443/files/',
)
check(
  '去掉 query/hash',
  settings.normalizeUrl('http://example.com:8900/files?x=1#y') === 'http://example.com:8900/files/',
)

let rejected = 0
for (const value of ['', 'ftp://example.com', 'http://', 'http://user:pass@example.com']) {
  try {
    settings.normalizeUrl(value)
  } catch {
    rejected += 1
  }
}
check('拒绝非法地址', rejected === 4, `${rejected}/4`)

check(
  '默认快捷键',
  settings.normalizeShortcut(settings.DEFAULT_GLOBAL_SHORTCUT) === 'Ctrl+Alt+E',
  settings.DEFAULT_GLOBAL_SHORTCUT,
)
check(
  '快捷键别名规范化',
  settings.normalizeShortcut('shift+control+e') === 'Ctrl+Shift+E',
)
check(
  '快捷键修饰键顺序',
  settings.normalizeShortcut('Alt+Ctrl+E') === 'Ctrl+Alt+E',
)
let shortcutRejected = 0
for (const value of ['', 'E', 'Ctrl+Alt', 'Ctrl+E+F', 'Ctrl+Alt+Ctrl+E', 'Ctrl+Alt+Foo']) {
  try {
    settings.normalizeShortcut(value)
  } catch {
    shortcutRejected += 1
  }
}
check('拒绝非法快捷键', shortcutRejected === 6, `${shortcutRejected}/6`)

const dir = mkdtempSync(join(tmpdir(), 'dragon-client-settings-'))
try {
  const saved = settings.save(dir, 'http://10.0.0.2:8900/files')
  check('保存并规范化', saved === 'http://10.0.0.2:8900/files/')
  const loaded = settings.load(dir)
  check('重新读取', loaded.serverUrl === saved)
  check('默认开机启动开启', loaded.launchAtStartup === true)
  check('默认快捷键启用', loaded.globalShortcutEnabled === true)
  check('默认快捷键值', loaded.globalShortcut === 'Ctrl+Alt+E')
  check('写入 JSON', readFileSync(join(dir, 'settings.json'), 'utf8').includes(saved))

  settings.savePreferences(dir, {
    launchAtStartup: false,
    globalShortcutEnabled: true,
    globalShortcut: 'shift+ctrl+space',
  })
  const prefs = settings.load(dir)
  check('保存开机启动偏好', prefs.launchAtStartup === false)
  check('规范化快捷键偏好', prefs.globalShortcut === 'Ctrl+Shift+Space')
  check('保存偏好保留地址', prefs.serverUrl === saved)
  settings.save(dir, 'http://10.0.0.3:8900/')
  const afterUrl = settings.load(dir)
  check('保存地址保留偏好', afterUrl.launchAtStartup === false)
  check('保存地址保留快捷键', afterUrl.globalShortcut === 'Ctrl+Shift+Space')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
