// 验证：AI 回合进行中点击顶部「本轮要求」浮条，会平滑定位到本轮用户消息处，
// 且定位后流式输出不会把视口拽回底部。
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
const mobile = process.env.MOBILE === '1'
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext(
  mobile
    ? {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      }
    : { viewport: { width: 1280, height: 800 } },
)
await context.addCookies([{ name: 'token', value: token, url: base }])
const page = await context.newPage()
if (process.env.DEBUG_SCROLL === '1') {
  await page.addInitScript(() => {
    window.__scrollLog = []
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get: desc.get,
      set(value) {
        const el = this
        if (el instanceof HTMLElement && el.classList.contains('dragon-chat-messages')) {
          window.__scrollLog.push({
            kind: 'set',
            value,
            time: Math.round(performance.now()),
            stack: String(new Error().stack).split('\n').slice(1, 5).join(' | '),
          })
        }
        desc.set.call(el, value)
      },
    })
    document.addEventListener(
      'scroll',
      (event) => {
        const el = event.target
        if (el instanceof HTMLElement && el.classList.contains('dragon-chat-messages')) {
          window.__scrollLog.push({
            kind: 'scroll',
            top: el.scrollTop,
            distance: el.scrollHeight - el.scrollTop - el.clientHeight,
            time: Math.round(performance.now()),
          })
        }
      },
      true,
    )
  })
}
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

const metrics = () =>
  page.evaluate(() => {
    const container = document.querySelector('.dragon-chat-messages')
    if (!container) return null
    const banner = container.querySelector('.dragon-chat-current-request')
    const users = container.querySelectorAll('.dragon-msg.user')
    const target = users[users.length - 1]
    const containerTop = container.getBoundingClientRect().top
    return {
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      distanceToBottom: container.scrollHeight - container.scrollTop - container.clientHeight,
      bannerVisible: !!banner,
      bannerHeight: banner ? banner.getBoundingClientRect().height : 0,
      targetTop: target ? target.getBoundingClientRect().top - containerTop : null,
    }
  })

let conversationId = null
try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat', { timeout: 20000 })
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 20000 })

  const beforeIds = new Set(
    (await fetch(`${base}/api/agent/conversations`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json())).conversations?.map((item) => item.id) || [],
  )

  await page.getByRole('button', { name: '新对话' }).first().click()
  await page.waitForSelector('.dragon-chat-empty', { timeout: 10000 })
  await page.waitForTimeout(800)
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
  await textarea.fill(
    '请写一篇约 3 万字符的散文，分成很多段落，逐段输出，不要调用任何工具，不要停在提纲。',
  )
  await textarea.press('Enter')

  await page.waitForSelector('.dragon-chat-current-request', { timeout: 20000 })
  check('忙碌态出现「本轮要求」浮条', true)

  // 等输出把消息区撑高，且视口自动贴底；多采样几次确认不是流式替换的瞬时高度。
  let before = null
  for (let i = 0; i < 40; i += 1) {
    await page.waitForTimeout(300)
    const sample = await metrics()
    if (
      sample &&
      sample.scrollHeight - sample.clientHeight > 600 &&
      sample.distanceToBottom < 120
    ) {
      before = sample
      break
    }
  }
  check(
    '点击前视口在底部',
    before && before.distanceToBottom < 120,
    before
      ? `距底 ${Math.round(before.distanceToBottom)}px，可滚动 ${Math.round(
          before.scrollHeight - before.clientHeight,
        )}px`
      : '无数据',
  )

  const jump = async () => {
    if (mobile) await page.locator('.dragon-chat-current-request').tap()
    else await page.locator('.dragon-chat-current-request').click()
    await page.waitForTimeout(1500)
  }
  await jump()
  let after = await metrics()
  // 流式更新可能刚好在点击瞬间把内容挤短，重试一次。
  if (after && before && after.scrollTop >= before.scrollTop - 100) {
    await jump()
    after = await metrics()
  }

  check(
    '点击后向上滚动',
    after && after.scrollTop < before.scrollTop - 200,
    after ? `${Math.round(before.scrollTop)} → ${Math.round(after.scrollTop)}` : '无数据',
  )
  check(
    '用户消息定位到浮条下方',
    after && after.targetTop !== null && after.targetTop >= -8 && after.targetTop <= after.bannerHeight + 140,
    after
      ? `targetTop=${Math.round(after.targetTop)} banner=${Math.round(after.bannerHeight)}`
      : '无数据',
  )

  // 继续流式输出，确认不会再被自动贴底拽回去。
  await page.waitForTimeout(2500)
  const later = await metrics()
  check(
    '流式输出后仍停留在定位处',
    later && Math.abs(later.scrollTop - after.scrollTop) < 260 && later.distanceToBottom > 200,
    later
      ? `scrollTop ${Math.round(after.scrollTop)} → ${Math.round(later.scrollTop)}, 距底 ${Math.round(later.distanceToBottom)}px`
      : '无数据',
  )

  if (process.env.DEBUG_SCROLL === '1') {
    const log = await page.evaluate(() => window.__scrollLog || [])
    console.log('SCROLL LOG', JSON.stringify(log.slice(-50), null, 2))
  }

  const stop = page.locator('.dragon-chat-composer .ant-btn-dangerous')
  if (await stop.count()) {
    await stop.first().click({ timeout: 5000 }).catch(() => {})
    await page
      .waitForFunction(
        () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
        null,
        { timeout: 20000 },
      )
      .catch(() => {})
  }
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
console.log('CHAT JUMP SMOKE OK')
