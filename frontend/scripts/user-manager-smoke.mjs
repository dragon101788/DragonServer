import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')

function makeToken(username) {
  return execFileSync(
    python,
    ['-c', `from src.account import create_access_token; print(create_access_token({"username":"${username}"}))`],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const adminToken = makeToken('dragon')
const guestToken = makeToken('guest')
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})

const checks = []
const allErrors = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

async function contextWith(token) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
  await context.addCookies([{ name: 'token', value: token, url: base }])
  const page = await context.newPage()
  page.on('pageerror', (error) => allErrors.push(`pageerror: ${error.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
      allErrors.push(`console: ${msg.text()}`)
    }
  })
  await page.addInitScript((value) => localStorage.setItem('dragon.token', value), token)
  return { context, page }
}

try {
  const admin = await contextWith(adminToken)
  await admin.page.goto(`${base}/userManager/`, { waitUntil: 'domcontentloaded' })
  await admin.page.waitForSelector('.um-user', { timeout: 15000 })
  check('用户管理加载', true, `${await admin.page.locator('.um-user').count()} 个用户`)
  await admin.page.locator('.um-user').nth(1).click()
  await admin.page.waitForSelector('.um-detail', { timeout: 10000 })
  await admin.page.getByRole('tab', { name: 'WebDAV' }).click()
  await admin.page.waitForSelector('.um-webdav-grid', { timeout: 5000 })
  check('WebDAV 面板', true)
  await admin.page.getByRole('tab', { name: '安全' }).click()
  await admin.page.waitForSelector('text=生成访问令牌', { timeout: 5000 })
  check('安全面板', true)
  await admin.context.close()

  const guest = await contextWith(guestToken)
  await guest.page.goto(`${base}/userManager/`, { waitUntil: 'domcontentloaded' })
  await guest.page.waitForSelector('text=仅 SuperAdmin 可访问', { timeout: 15000 })
  check('普通用户被拒绝', true)
  await guest.context.close()

  const files = await contextWith(adminToken)
  await files.page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await files.page.waitForSelector('header', { timeout: 15000 })
  await files.page.locator('[aria-label="更多"]').click()
  await files.page.getByText('个人设置', { exact: true }).click()
  await files.page.waitForSelector('.ant-drawer', { timeout: 10000 })
  await files.page.getByRole('tab', { name: '存储与目录' }).click()
  await files.page.waitForSelector('text=我的 WebDAV 目录', { timeout: 5000 })
  check('个人设置抽屉', true)
  await files.context.close()

  check('无页面异常', allErrors.length === 0, allErrors.join(' | '))
} catch (error) {
  console.log(`FAILED: ${error.message}`)
  console.log(allErrors)
  process.exitCode = 1
} finally {
  await browser.close()
}

if (checks.some((item) => !item.ok) || allErrors.length) {
  process.exitCode = 1
}
