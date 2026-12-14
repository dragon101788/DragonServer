// 桌面客户端行为冒烟（用 stub 模拟 dragonDesktop 桥）：
// 1. 客户端预览不了的扩展名，单击默认走系统默认应用，不再弹“暂不支持预览”；
// 2. “正在准备文件”阶段可以取消，取消后进度框消失且不弹错误。
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const testName = `client-openwith-smoke-${Date.now()}`
const testDir = resolve(root, 'workspace', testName)
const webDir = `/DragonServer服务目录/workspace/${testName}`

const token = execFileSync(
  python,
  ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
  { cwd: root, encoding: 'utf8' },
).trim()

mkdirSync(testDir, { recursive: true })
writeFileSync(resolve(testDir, 'sample.psd'), Buffer.from('psd-data'))
writeFileSync(resolve(testDir, 'sample.sketch'), Buffer.from('sketch-data'))

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript(() => {
  window.__openWithCalls = []
  window.__openWithPending = false
  window.dragonDesktop = {
    isDesktop: true,
    getApiBaseUrl: () => '',
    getPublicUrl: () => `${location.origin}/files/`,
    getOpenWithPrefs: () => ({}),
    listOpenWithApps: async () => ({
      ok: true,
      apps: [{ id: 'C:\\Apps\\Sample.exe', name: 'Sample', isDefault: true }],
      preferred: null,
    }),
    openWith: async (payload) => {
      window.__openWithCalls.push(payload)
      if (!window.__openWithPending) return { ok: true }
      return await new Promise((resolve) => {
        window.__openWithResolve = resolve
      })
    },
    cancelOpenWith: async () => {
      if (window.__openWithResolve) {
        window.__openWithResolve({ ok: false, canceled: true, error: '已取消' })
        window.__openWithResolve = null
      }
      return { ok: true }
    },
  }
})
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const fileName = (name) => page.locator('.dragon-file-name', { hasText: name }).first()

try {
  await page.goto(`${base}/files/#${webDir}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.dragon-file-name')).some((node) => node.textContent?.includes('sample.psd')),
    null,
    { timeout: 30_000 },
  )

  // ---------- 1. 不支持预览的类型默认交给系统应用 ----------
  await fileName('sample.psd').click()
  await page.waitForTimeout(800)
  const calls = await page.evaluate(() => window.__openWithCalls)
  const viewerCount = await page.locator('.dragon-doc-viewer').count()
  const unsupportedVisible = await page.locator('text=该文件类型暂不支持在线预览').count()
  check('不支持预览的类型调用系统默认应用', calls.length === 1 && calls[0].mode === 'default', JSON.stringify(calls))
  check('不再打开“暂不支持预览”弹窗', viewerCount === 0 && unsupportedVisible === 0)

  // ---------- 2. 正在准备文件时可取消 ----------
  await page.evaluate(() => {
    window.__openWithPending = true
    window.__openWithCalls = []
  })
  await fileName('sample.sketch').click()
  await page.waitForSelector('.ant-modal-title', { timeout: 5_000 })
  const title = await page.locator('.ant-modal-title').first().innerText()
  check('出现“正在准备文件”进度框', title.includes('正在准备文件'), title)
  const cancelButton = page.locator('.dragon-transfer-actions').getByRole('button', { name: /取\s*消/ })
  check('进度框提供取消按钮', (await cancelButton.count()) === 1)
  await cancelButton.click()
  await page
    .locator('.ant-modal-title', { hasText: '正在准备文件' })
    .waitFor({ state: 'hidden', timeout: 10_000 })
  const errorToast = await page.locator('.ant-message-error').count()
  check('取消后进度框消失', true)
  check('取消不弹错误提示', errorToast === 0)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  try {
    rmSync(testDir, { recursive: true, force: true })
  } catch {
    // 忽略清理失败。
  }
  const benign = pageErrors.filter(
    (item) =>
      !item.includes('favicon') &&
      !item.includes('Failed to load resource') &&
      !item.includes('net::ERR_ABORTED'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CLIENT OPEN WITH SMOKE OK')
