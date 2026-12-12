import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')

function makeToken() {
  return execFileSync(
    python,
    ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const token = makeToken()
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
const page = await context.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
})

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

let conversationId = null
try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat', { timeout: 20000 })
  check('聊天页面加载', true)
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 20000 })

  const beforeIds = new Set(
    (await fetch(`${base}/api/agent/conversations`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json())).conversations?.map((item) => item.id) || [],
  )

  await page.getByRole('button', { name: '新对话' }).first().click()
  await page.waitForSelector('.dragon-chat-empty', { timeout: 10000 })
  await page.waitForTimeout(1000)
  check('新建对话', true)

  const afterConversations =
    (await fetch(`${base}/api/agent/conversations`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json())).conversations || []
  conversationId =
    afterConversations.find((item) => !beforeIds.has(item.id))?.id ||
    afterConversations[0]?.id ||
    null

  const textarea = page.locator('.dragon-chat-composer textarea')
  await textarea.fill('请只回复 OK，不要调用任何工具。')
  await page.waitForTimeout(300)
  await textarea.press('Enter')

  await page.waitForSelector('.dragon-msg.user', { timeout: 15000 })
  await page.waitForSelector('.dragon-msg.assistant .dragon-md', { timeout: 90000 })
  const reply = await page.locator('.dragon-msg.assistant .dragon-md').last().innerText()
  check('AI 回复', reply.trim().length > 0, reply.slice(0, 80))

  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
    null,
    { timeout: 90000 },
  )
  check('回合结束', true)

  const embed = await context.newPage()
  await embed.goto(`${base}/chat/?embed=1`, { waitUntil: 'domcontentloaded' })
  await embed.waitForSelector('.dragon-chat', { timeout: 20000 })
  const sidebarCount = await embed.locator('.dragon-chat-sidebar').count()
  check('嵌入模式隐藏侧栏', sidebarCount === 0)
  await embed.close()
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  if (conversationId) {
    try {
      const response = await fetch(
        `${base}/api/agent/conversations/${encodeURIComponent(conversationId)}/delete`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        },
      )
      check('清理测试对话', response.ok, String(response.status))
    } catch (error) {
      check('清理测试对话', false, error.message)
    }
  }
  check('无页面异常', errors.length === 0, errors.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CHAT SMOKE OK')
