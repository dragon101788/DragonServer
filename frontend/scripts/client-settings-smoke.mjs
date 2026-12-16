import { _electron as electron } from 'playwright'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const electronPath =
  process.env.DRAGON_ELECTRON ||
  'D:/DragonServer/launcher-ui/node_modules/electron/dist/electron.exe'
const clientDir = 'D:/DragonServer/dragon-client'
const userData = mkdtempSync(join(tmpdir(), 'dragon-client-userdata-'))
const savedUrl = 'http://127.0.0.1:8800/files/'

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function waitHeader(page) {
  await page.waitForSelector('header', { timeout: 20_000 })
  await page.waitForTimeout(500)
}

async function openConnectionSettings(page) {
  await waitHeader(page)
  await page.getByRole('button', { name: '更多', exact: true }).click()
  const menu = page.locator('.ant-dropdown:visible')
  await menu.getByText('设置', { exact: true }).waitFor({ timeout: 10_000 })
  await menu.getByText('设置', { exact: true }).click()
  await page.waitForSelector('.ss-body', { timeout: 15_000 })
  await page.locator('.ss-nav').getByText('服务器连接设置', { exact: true }).click()
  await page.waitForSelector('#conn-host', { timeout: 10_000 })
}

let app
try {
  app = await electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: clientDir,
    env: {
      ...process.env,
      DRAGON_CLIENT_URL: `${base}/`,
      DRAGON_CLIENT_USER_DATA: userData,
    },
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await waitHeader(page)

  check(
    '主窗口菜单栏隐藏',
    (await app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows()
      return Boolean(windows[0] && windows[0].isMenuBarVisible())
    })) === false,
  )

  await page.getByRole('button', { name: '更多', exact: true }).click()
  await page.waitForTimeout(300)
  const moreMenuText = await page.locator('.ant-dropdown:visible').innerText()
  check(
    '更多菜单不再包含客户端设置',
    !moreMenuText.includes('客户端设置') && moreMenuText.includes('设置'),
    moreMenuText.replace(/\s+/g, ' ').slice(0, 100),
  )
  await page.keyboard.press('Escape')

  await openConnectionSettings(page)
  check(
    '打开连接设置显示当前地址',
    (await page.inputValue('#conn-host')) === '127.0.0.1',
    await page.inputValue('#conn-host'),
  )
  const portValue = await page.inputValue('#conn-port')
  check('打开连接设置显示当前端口', portValue === '8800', portValue)

  await page.locator('.ss-drawer').getByRole('button', { name: '保存并重连' }).click()
  await page.waitForTimeout(1500)

  const settingsFile = join(userData, 'settings.json')
  check('设置文件已写入', existsSync(settingsFile))
  if (existsSync(settingsFile)) {
    const data = JSON.parse(readFileSync(settingsFile, 'utf8'))
    check('保存地址已规范化', data.serverUrl === savedUrl, data.serverUrl)
  }

  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await openConnectionSettings(page)
  await page.fill('#conn-host', 'bad host')
  await page.waitForTimeout(300)
  const errorVisible = await page.getByText('不要包含路径、空格或参数').count()
  const saveDisabled = await page
    .locator('.ss-drawer')
    .getByRole('button', { name: '保存并重连' })
    .isDisabled()
  check('非法地址显示错误并禁用保存', errorVisible > 0 && saveDisabled)

  // 桌面客户端设置：开机启动与全局快捷键。
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await waitHeader(page)
  await page.getByRole('button', { name: '更多', exact: true }).click()
  const settingsMenu = page.locator('.ant-dropdown:visible')
  await settingsMenu.getByText('设置', { exact: true }).waitFor({ timeout: 10_000 })
  await settingsMenu.getByText('设置', { exact: true }).click()
  await page.waitForSelector('.ss-body', { timeout: 15_000 })
  await page.locator('.ss-nav').getByText('桌面客户端', { exact: true }).click()
  await page.waitForSelector('.dragon-desktop-settings', { timeout: 10_000 })
  check('桌面客户端设置分栏显示', true)

  const startupSwitch = page.locator('.dragon-desktop-settings .ant-switch').first()
  const startupDisabled = await startupSwitch.evaluate(
    (el) =>
      Boolean(el.disabled) ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.classList.contains('ant-switch-disabled'),
  )
  check('临时数据目录禁用开机启动开关', startupDisabled)

  const shortcutInput = page.locator('.dragon-desktop-settings input[readonly]').first()
  check(
    '默认全局快捷键显示 Ctrl+Alt+E',
    (await shortcutInput.inputValue()) === 'Ctrl+Alt+E',
    await shortcutInput.inputValue(),
  )
  await shortcutInput.click()
  await page.keyboard.press('Control+Alt+k')
  let shortcutSaved = false
  for (let index = 0; index < 24; index += 1) {
    await page.waitForTimeout(250)
    try {
      const data = JSON.parse(readFileSync(settingsFile, 'utf8'))
      if (data.globalShortcut === 'Ctrl+Alt+K') {
        shortcutSaved = true
        break
      }
    } catch {
      /* 写入瞬间文件可能尚未就绪 */
    }
  }
  check('录制并保存新的全局快捷键', shortcutSaved)
  check(
    '快捷键输入框显示新组合键',
    (await shortcutInput.inputValue()) === 'Ctrl+Alt+K',
    await shortcutInput.inputValue(),
  )

  await page
    .locator('.dragon-desktop-settings')
    .getByRole('button', { name: '恢复默认' })
    .click()
  let shortcutReset = false
  for (let index = 0; index < 24; index += 1) {
    await page.waitForTimeout(250)
    try {
      const data = JSON.parse(readFileSync(settingsFile, 'utf8'))
      if (data.globalShortcut === 'Ctrl+Alt+E') {
        shortcutReset = true
        break
      }
    } catch {
      /* 忽略 */
    }
  }
  check('恢复默认全局快捷键', shortcutReset)

  const settingsWindowPromise = app.waitForEvent('window')
  await page.evaluate(() => window.dragonDesktop?.openSettings?.())
  const settingsPage = await settingsWindowPromise
  await settingsPage.waitForLoadState('domcontentloaded')
  await settingsPage.waitForFunction(
    () => (document.getElementById('global-shortcut')?.value || '').length > 0,
  )
  check(
    '原生设置窗口显示当前快捷键',
    (await settingsPage.inputValue('#global-shortcut')) === 'Ctrl+Alt+E',
    await settingsPage.inputValue('#global-shortcut'),
  )
  check(
    '原生设置窗口在临时数据目录禁用开机启动',
    await settingsPage.locator('#launch-at-startup').evaluate((el) => el.disabled),
  )
  await settingsPage.evaluate(() => window.dragonClientSettings.close())
} finally {
  if (app) await app.close().catch(() => {})
  try {
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch {
    /* Windows 上 Electron 可能还持有缓存文件；测试目录可留在临时目录 */
  }
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
