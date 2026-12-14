// 统一“检查更新”前端流程冒烟（用 stub 模拟桌面客户端桥）：
// 菜单文案、检查客户端更新、下载进度、已下载通知与立即重启按钮、界面更新后自动刷新并提示。
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const token = execFileSync(
  python,
  ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
  { cwd: root, encoding: 'utf8' },
).trim()

const checks = []
const pageErrors = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript((value) => {
  localStorage.setItem('dragon.token', value)
  window.__updates = { calls: [], restart: 0 }
  window.dragonDesktop = {
    isDesktop: true,
    getApiBaseUrl: () => '',
    getPublicUrl: () => `${location.origin}/files/`,
    getUiVersion: () => '{}',
    checkUiUpdate: () => {
      window.__updates.uiChecks = (window.__updates.uiChecks || 0) + 1
    },
    onUiUpdateResult: (callback) => {
      window.__uiUpdateCallback = callback
    },
    offUiUpdateResult: () => {},
    checkUpdates: (manual) => {
      window.__updates.calls.push(Boolean(manual))
    },
    onUpdateProgress: (callback) => {
      window.__updates.progressCallback = callback
    },
    offUpdateProgress: () => {},
    onUpdateResult: (callback) => {
      window.__updates.resultCallback = callback
    },
    offUpdateResult: () => {},
    restartAndUpdate: async () => {
      window.__updates.restart += 1
      return { ok: true }
    },
  }
}, token)

const page = await context.newPage()
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
    pageErrors.push(`console: ${msg.text()}`)
  }
})

async function openMoreMenu() {
  await page.locator('[aria-label="更多"]').first().click()
  const menu = page.locator('.ant-dropdown:visible')
  await menu.waitFor({ timeout: 5000 })
  return menu
}

try {
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('header', { timeout: 20000 })
  await page.waitForTimeout(400)

  let menu = await openMoreMenu()
  const menuText = (await menu.innerText()).replace(/\s+/g, ' ')
  check(
    '更多菜单显示「检查更新」',
    menuText.includes('检查更新') && !menuText.includes('检查界面更新'),
    menuText.slice(0, 120),
  )
  await menu.getByText('检查更新', { exact: true }).click()
  await page.waitForFunction(() => window.__updates.calls.length === 1, null, {
    timeout: 5000,
  })
  check('点击后调用原生统一检查', true)

  await page.evaluate(() => {
    window.__updates.progressCallback({ stage: 'download', percent: 42, received: 42, total: 100 })
  })
  await page.getByText('正在下载客户端更新 42%').waitFor({ timeout: 5000 })
  check('显示客户端更新下载进度', true)

  await page.evaluate(() => {
    window.__updates.resultCallback({
      app: { status: 'downloaded', version: '2.0.0' },
      ui: 'latest',
      manual: true,
    })
  })
  await page.getByText('客户端新版本已下载').waitFor({ timeout: 5000 })
  await page.getByText('版本 2.0.0，退出后自动更新，下次启动生效。').waitFor({ timeout: 5000 })
  check('已下载通知显示版本与说明', true)
  const restartButton = page.getByRole('button', { name: '立即重启更新' })
  check('通知提供「立即重启更新」按钮', (await restartButton.count()) === 1)
  await restartButton.click()
  await page.waitForFunction(() => window.__updates.restart === 1, null, { timeout: 5000 })
  check('点击立即重启调用客户端重启更新', true)

  // 再检查一次：界面更新时自动刷新并提示。
  await page.keyboard.press('Escape')
  menu = await openMoreMenu()
  await menu.getByText('检查更新', { exact: true }).click()
  await page.waitForFunction(() => window.__updates.calls.length === 2, null, {
    timeout: 5000,
  })
  const reloaded = page.waitForEvent('load', { timeout: 15000 })
  await page.evaluate(() => {
    window.__updates.resultCallback({
      app: { status: 'latest', version: '2.0.0' },
      ui: 'updated',
      manual: true,
    })
  })
  await reloaded
  await page.waitForSelector('header', { timeout: 15000 })
  await page.getByText('界面已更新').waitFor({ timeout: 5000 })
  check('界面更新后自动刷新并提示', true)
  check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
} catch (error) {
  console.log(`FAILED: ${error.message}`)
  console.log(pageErrors)
  process.exitCode = 1
} finally {
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length || pageErrors.length) process.exitCode = 1
