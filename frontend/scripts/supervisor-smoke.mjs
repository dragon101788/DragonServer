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
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
const errors = []
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
})
page.on('dialog', (dialog) => dialog.accept())
// 本机直连时 /api/session 返回 401 属于原有行为，这里用空会话响应避免无意义的控制台报错。
await page.route('**/api/session', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
)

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
  await page.waitForSelector('.service-item', { timeout: 15000 })
  const count = await page.locator('.service-item').count()
  check('状态页加载', count >= 2, `${count} 个服务`)
  check('Token 已注入', (await page.content()).includes('const TOKEN = "'), '监管 API 可用')

  const emailText = await page.locator('#email-chip').innerText()
  check('邮件状态显示', /邮件|dry-run/.test(emailText), emailText)

  await page.waitForFunction(
    () => !(document.querySelector('#cert-chip')?.textContent || '').includes('检查中'),
    null,
    { timeout: 10000 },
  )
  const certText = await page.locator('#cert-chip').innerText()
  check('证书状态显示', /证书/.test(certText), certText)

  const oldSettingsButtons = await page.locator('#aliyun-open, #email-open, #test-email').count()
  check('顶部旧设置按钮已移除', oldSettingsButtons === 0)
  await page.locator('#settings-open').click()
  await page.waitForSelector('#settings-drawer:not(.hidden)', { timeout: 5000 })
  await page.waitForSelector('#e-host', { timeout: 5000 })
  const emailPanelVisible = await page.locator('#ss-section-email').isVisible()
  const testMailVisible = await page.locator('#email-config-test').isVisible()
  check('设置抽屉·邮件设置', emailPanelVisible && testMailVisible)
  await page.locator('.ss-nav [data-settings-section="aliyun"]').click()
  await page.waitForFunction(
    () => !document.querySelector('#ss-section-aliyun')?.classList.contains('hidden'),
    null,
    { timeout: 5000 },
  )
  await page.waitForSelector('#a-access-key', { timeout: 5000 })
  await page.waitForFunction(
    () => !(document.querySelector('#aliyun-summary')?.textContent || '').includes('读取中'),
    null,
    { timeout: 10000 },
  )
  check('设置抽屉·阿里云设置', await page.locator('#ss-section-aliyun').isVisible())
  await page.locator('#settings-drawer .ss-head [data-close-settings]').click()
  await page.waitForFunction(
    () => document.querySelector('#settings-drawer')?.classList.contains('hidden'),
    null,
    { timeout: 5000 },
  )
  check('设置抽屉关闭', true)

  await page.waitForSelector('#live-conn.online', { timeout: 15000 })
  check('实时流连接', true)

  await page.locator('#tab-tasks').click()
  await page.waitForSelector('button[data-task="ssl-renew"]', { timeout: 10000 })
  check('计划任务列表', true)
  await page.locator('button[data-task="ssl-renew"]').click()
  await page.waitForFunction(
    () => (document.querySelector('#log-console')?.innerText || '').length > 20,
    null,
    { timeout: 10000 },
  )
  check('任务日志显示', true)
  await page.locator('#tab-services').click()
  await page.waitForSelector('.service-item[data-name="DragonServer8800"]', { timeout: 10000 })

  await page.locator('.service-item[data-name="DragonServer8800"]').click()
  await page.waitForFunction(
    () => (document.querySelector('#log-meta')?.textContent || '').includes('DragonServer8800'),
    null,
    { timeout: 5000 },
  )
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#log-console')
      return el && !el.querySelector('.console-empty') && el.innerText.trim().length > 0
    },
    null,
    { timeout: 10000 },
  )
  const logText = await page.locator('#log-console').innerText()
  check('选中服务切换日志', logText.length > 0, `${logText.slice(0, 60)}`)

  // 添加临时服务
  await page.locator('#add-service').click()
  await page.waitForSelector('#edit-modal:not(.hidden)', { timeout: 5000 })
  await page.locator('#f-name').fill('StatusSmoke')
  await page.locator('#f-display').fill('状态页测试')
  await page.locator('#f-mode').selectOption('command')
  await page.locator('#f-command').fill('ping -n 120 127.0.0.1')
  await page.locator('#f-health-type').selectOption('none')
  await page.locator('#edit-save').click()
  const item = page.locator('.service-item[data-name="StatusSmoke"]')
  await item.waitFor({ timeout: 10000 })
  await page.waitForFunction(
    () => document.querySelector('.service-item[data-name="StatusSmoke"]')?.classList.contains('active'),
    null,
    { timeout: 10000 },
  )
  check('添加服务并选中', true)

  await page.locator('#log-actions button[data-log-action="start"]').click()
  await page.waitForFunction(
    () => /正常|运行中/.test(document.querySelector('#log-badge')?.textContent || ''),
    null,
    { timeout: 20000 },
  )
  check('启动服务', true)

  await page.locator('#log-actions button[data-log-action="stop"]').click()
  await page.waitForFunction(
    () => document.querySelector('#log-badge')?.textContent === '已停止',
    null,
    { timeout: 20000 },
  )
  check('停止服务', true)

  await page.locator('#log-actions button[data-log-action="delete"]').click()
  await page.waitForFunction(
    () => !document.querySelector('.service-item[data-name="StatusSmoke"]'),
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
