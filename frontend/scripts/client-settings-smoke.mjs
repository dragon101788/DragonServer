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

async function openSettings(app, page) {
  await page.getByRole('button', { name: '更多', exact: true }).click()
  const [settingsPage] = await Promise.all([
    app.waitForEvent('window', { timeout: 15_000 }),
    page.locator('.ant-dropdown:visible').getByText('客户端设置', { exact: true }).click(),
  ])
  await settingsPage.waitForSelector('#server-url', { timeout: 15_000 })
  return settingsPage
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
  await page.waitForTimeout(1200)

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
    '更多菜单包含客户端设置',
    moreMenuText.includes('客户端设置'),
    moreMenuText.replace(/\s+/g, ' ').slice(0, 80),
  )
  const [settingsPage] = await Promise.all([
    app.waitForEvent('window', { timeout: 15_000 }),
    page.locator('.ant-dropdown:visible').getByText('客户端设置', { exact: true }).click(),
  ])
  await settingsPage.waitForSelector('#server-url', { timeout: 15_000 })
  check(
    '打开设置显示当前地址',
    (await settingsPage.inputValue('#server-url')) === `${base}/`,
    await settingsPage.inputValue('#server-url'),
  )

  await settingsPage.fill('#server-url', savedUrl.replace(/\/$/, ''))
  await settingsPage.click('#save')
  await page.waitForURL(`${base}/files/`, { timeout: 20_000 })
  check('保存后主窗口仍可用', page.url().startsWith(`${base}/files/`), page.url())

  const settingsFile = join(userData, 'settings.json')
  check('设置文件已写入', existsSync(settingsFile))
  if (existsSync(settingsFile)) {
    const data = JSON.parse(readFileSync(settingsFile, 'utf8'))
    check('保存地址已规范化', data.serverUrl === savedUrl, data.serverUrl)
  }

  await page.waitForTimeout(800)
  const settingsPage2 = await openSettings(app, page)
  check(
    '重新打开显示保存地址',
    (await settingsPage2.inputValue('#server-url')) === savedUrl,
    await settingsPage2.inputValue('#server-url'),
  )

  await settingsPage2.fill('#server-url', 'ftp://example.com')
  await settingsPage2.click('#save')
  await settingsPage2.waitForTimeout(300)
  const errorText = await settingsPage2.textContent('#error')
  check('非法地址显示错误', Boolean(errorText && errorText.includes('http')), errorText || '')
  check('非法地址不关闭设置窗口', (await settingsPage2.locator('#server-url').count()) === 1)
  await settingsPage2.click('#cancel')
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
