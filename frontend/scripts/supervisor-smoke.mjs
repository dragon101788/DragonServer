import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.SUPERVISOR_BASE || 'http://127.0.0.1:8804'
const root = resolve(process.cwd(), '..')
const token = (() => {
  try {
    return readFileSync(resolve(root, 'config', 'supervisor_token'), 'utf8').trim()
  } catch {
    return process.env.DRAGON_SUPERVISOR_TOKEN || ''
  }
})()

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
})
page.on('dialog', (dialog) => dialog.accept())

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

async function cleanup() {
  if (!token) return
  try {
    await fetch(`${base}/api/supervisor/programs/StatusSmoke`, {
      method: 'DELETE',
      headers: { 'x-supervisor-token': token },
    })
  } catch {
    /* ignore */
  }
}

try {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.card', { timeout: 15000 })
  const cards = await page.locator('.card').count()
  check('状态页加载', cards >= 2, `${cards} 个服务卡片`)
  check('Token 已注入', (await page.content()).includes('const TOKEN = "'), '监管 API 可用')

  const emailText = await page.locator('#email-chip').innerText()
  check('邮件状态显示', /邮件|dry-run/.test(emailText), emailText)

  await page.waitForSelector('#live-conn.online', { timeout: 15000 })
  check('实时流连接', true)

  await page.locator('#services .card[data-name="DragonServer8800"] button[data-action="logs"]').click()
  await page.waitForFunction(
    () => document.querySelector('#live-filter')?.value === 'DragonServer8800',
    null,
    { timeout: 5000 },
  )
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#live-log')
      return el && !el.querySelector('.live-empty') && el.innerText.trim().length > 0
    },
    null,
    { timeout: 10000 },
  )
  const liveText = await page.locator('#live-log').innerText()
  check('实时日志面板', liveText.length > 0, `${liveText.slice(0, 60)}`)

  // 添加临时服务
  await page.locator('#add-service').click()
  await page.waitForSelector('#edit-modal:not(.hidden)', { timeout: 5000 })
  await page.locator('#f-name').fill('StatusSmoke')
  await page.locator('#f-display').fill('状态页测试')
  await page.locator('#f-mode').selectOption('command')
  await page.locator('#f-command').fill('ping -n 120 127.0.0.1')
  await page.locator('#f-health-type').selectOption('none')
  await page.locator('#edit-save').click()
  const card = page.locator('#services .card[data-name="StatusSmoke"]')
  await card.waitFor({ timeout: 10000 })
  check('添加服务', true)

  await card.locator('button[data-action="start"]').click()
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#services .card[data-name="StatusSmoke"] .badge')
      return el && /正常|运行中/.test(el.textContent || '')
    },
    null,
    { timeout: 20000 },
  )
  check('启动服务', true)

  await card.locator('button[data-action="stop"]').click()
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#services .card[data-name="StatusSmoke"] .badge')
      return el && el.textContent === '已停止'
    },
    null,
    { timeout: 20000 },
  )
  check('停止服务', true)

  await card.locator('button[data-action="delete"]').click()
  await page.waitForFunction(
    () => !document.querySelector('#services .card[data-name="StatusSmoke"]'),
    null,
    { timeout: 10000 },
  )
  check('删除服务', true)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  await cleanup()
  check('无页面异常', errors.length === 0, errors.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('SUPERVISOR SMOKE OK')
