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
