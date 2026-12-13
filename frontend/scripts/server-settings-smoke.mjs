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

async function contextWith(token, viewport = { width: 1440, height: 950 }) {
  const context = await browser.newContext({ viewport })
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

async function openServerSettings(page) {
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('header', { timeout: 15000 })
  await page.locator('[aria-label="更多"]').first().click()
  await page.getByText('服务器设置', { exact: true }).waitFor({ timeout: 15000 })
  await page.getByText('服务器设置', { exact: true }).click()
  await page.waitForSelector('.ss-body', { timeout: 15000 })
}

try {
  const admin = await contextWith(adminToken)
  await openServerSettings(admin.page)
  check('服务器设置抽屉打开', true)

  await admin.page.waitForSelector('.um-user', { timeout: 15000 })
  check('用户列表加载', true, `${await admin.page.locator('.um-user').count()} 个用户`)
  await admin.page.locator('.um-user').nth(1).click()
  await admin.page.waitForSelector('.um-detail', { timeout: 10000 })
  await admin.page.getByRole('tab', { name: 'WebDAV' }).click()
  await admin.page.waitForSelector('.um-webdav-grid', { timeout: 5000 })
  check('WebDAV 面板', true)
  await admin.page.getByRole('tab', { name: '安全' }).click()
  await admin.page.waitForSelector('text=生成访问令牌', { timeout: 5000 })
  check('安全面板', true)

  await admin.page.getByRole('menuitem', { name: '阿里云与证书' }).click()
  await admin.page.waitForSelector('.ss-cards', { timeout: 15000 })
  check('阿里云面板', true)
  await admin.page.waitForSelector('text=DNS 记录', { timeout: 5000 })
  check('DNS 记录区域', true)
  await admin.context.close()

  const mobile = await contextWith(adminToken, { width: 390, height: 844 })
  await openServerSettings(mobile.page)
  await mobile.page.waitForSelector('.ss-segmented', { timeout: 5000 })
  await mobile.page.waitForSelector('.um-user', { timeout: 15000 })
  check('移动端服务器设置全屏', true)
  await mobile.page.locator('.um-user').first().click()
  await mobile.page.waitForSelector('[aria-label="返回用户列表"]', { timeout: 5000 })
  check('移动端进入用户详情', true)
  await mobile.page.locator('[aria-label="返回用户列表"]').click()
  await mobile.page.waitForSelector('.um-user', { timeout: 5000 })
  check('移动端返回用户列表', true)
  await mobile.context.close()

  const guest = await contextWith(guestToken)
  await guest.page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await guest.page.waitForSelector('header', { timeout: 15000 })
  await guest.page.locator('[aria-label="更多"]').first().click()
  await guest.page.waitForTimeout(1500)
  const visible = await guest.page.getByText('服务器设置', { exact: true }).count()
  check('普通用户看不到服务器设置', visible === 0)
  const response = await guest.context.request.get(`${base}/api/admin/server/aliyun`, {
    headers: { Authorization: `Bearer ${guestToken}` },
  })
  check('普通用户接口 403', response.status() === 403, `HTTP ${response.status()}`)
  const missing = await guest.context.request.get(`${base}/userManager/`)
  check('独立用户管理路由已下线', missing.status() === 404, `HTTP ${missing.status()}`)
  await guest.context.close()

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
