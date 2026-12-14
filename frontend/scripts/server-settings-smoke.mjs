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

async function openServerSettings(page, mobile = false) {
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('header', { timeout: 15000 })
  await page.locator('[aria-label="更多"]').first().click()
  const menu = page.locator('.ant-dropdown:visible, .dragon-more-sheet')
  await menu.getByText('设置', { exact: true }).waitFor({ timeout: 15000 })
  await menu.getByText('设置', { exact: true }).click()
  await page.waitForSelector('.ss-body', { timeout: 15000 })
  if (mobile) {
    const tab = page.locator('.ss-segmented').getByText('用户管理', { exact: true })
    await tab.scrollIntoViewIfNeeded()
    await tab.click()
  } else {
    await page.getByRole('menuitem', { name: '用户管理' }).click()
  }
}

try {
  const admin = await contextWith(adminToken)
  await openServerSettings(admin.page)
  check('设置抽屉打开', true)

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

  await admin.page.getByRole('menuitem', { name: '服务与任务' }).click()
  await admin.page.waitForSelector('.ss-sup-panel', { timeout: 15000 })
  await admin.page.waitForSelector('.ss-sup-item', { timeout: 15000 })
  const iframeCount = await admin.page.locator('iframe.ss-iframe').count()
  check('服务与任务原生面板', iframeCount === 0, `${await admin.page.locator('.ss-sup-item').count()} 项`)
  const serviceItem = admin.page.locator('.ss-sup-item', { hasText: 'DragonServer8800' }).first()
  await serviceItem.click()
  await admin.page.waitForFunction(
    () => {
      const text = (document.querySelector('.ss-sup-console')?.innerText || '').trim()
      return text.length > 0 && !text.includes('加载最近日志')
    },
    null,
    { timeout: 15000 },
  )
  check('服务日志加载', true)
  await admin.page.locator('.ss-sup-tab', { hasText: '计划任务' }).click()
  await admin.page.waitForSelector('.ss-sup-item', { timeout: 10000 })
  const taskItem = admin.page.locator('.ss-sup-item', { hasText: 'SSL 证书续期' }).first()
  await taskItem.waitFor({ timeout: 10000 })
  await taskItem.click()
  check('计划任务列表', true)
  await admin.page.locator('.ss-sup-list-head button', { hasText: '添加' }).click()
  await admin.page.getByText('添加计划任务', { exact: true }).waitFor({ timeout: 5000 })
  await admin.page.getByText('一次性任务', { exact: true }).waitFor({ timeout: 5000 })
  check('一次性任务编辑弹窗', true)
  await admin.page.keyboard.press('Escape')
  await admin.page
    .getByText('添加计划任务', { exact: true })
    .waitFor({ state: 'hidden', timeout: 5000 })

  await admin.page.getByRole('menuitem', { name: '服务器连接设置' }).click()
  await admin.page.waitForSelector('text=当前访问地址', { timeout: 15000 })
  await admin.page.waitForSelector('text=推荐客户端连接地址', { timeout: 5000 })
  check('服务器连接设置面板', true)

  await admin.page.getByRole('menuitem', { name: '邮件与告警' }).click()
  await admin.page.waitForSelector('text=SMTP 邮件通道', { timeout: 15000 })
  await admin.page.waitForSelector('text=告警与 AI 分析策略', { timeout: 5000 })
  check('邮件与告警面板', true)
  await admin.page.getByRole('menuitem', { name: '阿里云与证书' }).click()
  await admin.page.waitForSelector('.ss-cards', { timeout: 15000 })
  check('阿里云面板', true)
  await admin.page.waitForSelector('text=DNS 记录', { timeout: 5000 })
  check('DNS 记录区域', true)
  await admin.page.waitForSelector('text=证书续期策略', { timeout: 5000 })
  await admin.page.waitForSelector('text=DDNS 动态解析', { timeout: 5000 })
  check('阿里云扩展面板', true)
  await admin.page.getByRole('menuitem', { name: '站点托管' }).click()
  await admin.page.waitForSelector('text=保存站点托管设置', { timeout: 15000 })
  check('站点托管面板', true)
  await admin.page.getByRole('menuitem', { name: 'AI 默认' }).click()
  await admin.page.waitForSelector('text=保存 AI 默认设置', { timeout: 15000 })
  check('AI 默认面板', true)
  await admin.context.close()

  const mobile = await contextWith(adminToken, { width: 390, height: 844 })
  await openServerSettings(mobile.page, true)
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
  await guest.page.waitForTimeout(800)
  const guestMenu = guest.page.locator('.ant-dropdown:visible, .dragon-more-sheet')
  const guestSettings = await guestMenu.getByText('设置', { exact: true }).count()
  check('普通用户可见统一设置入口', guestSettings > 0)
  await guestMenu.getByText('设置', { exact: true }).click()
  await guest.page.waitForSelector('.ss-body', { timeout: 15000 })
  await guest.page.waitForSelector('.ss-nav', { timeout: 10000 })
  const guestNav = await guest.page.locator('.ss-nav .ant-menu-item').allInnerTexts()
  const guestHasAdmin = guestNav.some((label) =>
    ['用户管理', '服务与任务', '邮件与告警', '阿里云与证书', '站点托管', 'AI 默认'].includes(label.trim()),
  )
  check(
    '普通用户设置没有服务器管理项',
    !guestHasAdmin && guestNav.some((label) => label.includes('服务器连接设置')),
    guestNav.join(' / '),
  )
  await guest.page.keyboard.press('Escape')
  await guest.page.waitForTimeout(300)
  const response = await guest.context.request.get(`${base}/api/admin/server/aliyun`, {
    headers: { Authorization: `Bearer ${guestToken}` },
  })
  check('普通用户接口 403', response.status() === 403, `HTTP ${response.status()}`)
  for (const path of ['/api/admin/server/email', '/api/admin/server/site-hosting', '/api/admin/server/ai']) {
    const res = await guest.context.request.get(`${base}${path}`, {
      headers: { Authorization: `Bearer ${guestToken}` },
    })
    check(`普通用户 ${path} 403`, res.status() === 403, `HTTP ${res.status()}`)
  }
  const guestConnection = await guest.context.request.get(`${base}/api/settings/connection`, {
    headers: { Authorization: `Bearer ${guestToken}` },
  })
  check('普通用户可读连接信息', guestConnection.status() === 200, `HTTP ${guestConnection.status()}`)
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
