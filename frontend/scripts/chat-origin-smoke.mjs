import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'https://127.0.0.1:8900'
const apiBase = process.env.API_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const token = execFileSync(
  python,
  ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
  { cwd: root, encoding: 'utf8' },
).trim()

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  ignoreHTTPSErrors: true,
})
await context.addCookies([{ name: 'token', value: token, url: base }])
const page = await context.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() !== 'error') return
  const text = msg.text()
  if (text.includes('Failed to load resource') && text.includes('404')) return
  errors.push(`console: ${text}`)
})

const before = new Set(
  (await fetch(`${apiBase}/api/agent/conversations`, {
    headers: { Authorization: `Bearer ${token}` },
  })
    .then((response) => response.json())
    .then((data) => data.conversations || [])).map((item) => item.id),
)

let conversationId = null
try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat', { timeout: 20_000 })
  check('聊天页面加载', true)
  check(
    'WebSocket 在线',
    await page
      .waitForSelector('.dragon-chat-conn.online', { timeout: 20_000 })
      .then(() => true)
      .catch(() => false),
  )

  await page.getByRole('button', { name: '新对话' }).first().click()
  check(
    '新建对话成功',
    await page
      .waitForSelector('.dragon-chat-empty', { timeout: 15_000 })
      .then(() => true)
      .catch(() => false),
  )

  let created = null
  const started = Date.now()
  while (Date.now() - started < 10_000) {
    const after = await fetch(`${apiBase}/api/agent/conversations`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json())
    created = (after.conversations || []).find((item) => !before.has(item.id)) || null
    if (created) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  conversationId = created?.id || null
  check('服务端已创建会话', Boolean(conversationId), conversationId || '')
  check(
    '无跨域 403',
    !errors.some((text) => text.includes('403') || text.includes('cross-origin')),
    errors.slice(0, 2).join(' | '),
  )
} finally {
  if (conversationId) {
    await fetch(`${apiBase}/api/agent/conversations/${conversationId}/delete`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    }).catch(() => {})
  }
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
