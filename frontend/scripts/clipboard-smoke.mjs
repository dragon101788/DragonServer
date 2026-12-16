import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const demo = `clipboard-smoke-${Date.now()}`
const enc = encodeURIComponent

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

async function mkcol(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, { method: 'MKCOL', headers: auth })
  if (!response.ok && response.status !== 405) {
    throw new Error(`MKCOL ${path} -> ${response.status}`)
  }
}

async function put(path, body) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

async function exists(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, { method: 'HEAD', headers: auth })
  return response.ok
}

async function waitForFile(path, expected, timeout = 15_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if ((await exists(path)) === expected) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

const pathOf = (...parts) => parts.map(enc).join('/')
const src = pathOf(demo, 'src')
const dest = pathOf(demo, 'dest')
const hashOf = (...parts) => parts.map(enc).join('/')

await mkcol(enc(demo))
await mkcol(src)
await mkcol(dest)
await mkcol(pathOf(demo, 'sub'))
await put(pathOf(demo, 'src', 'a.txt'), 'a')
await put(pathOf(demo, 'src', 'b.txt'), 'b')
await put(pathOf(demo, 'src', 'm1.txt'), 'm1')
await put(pathOf(demo, 'src', 'm2.txt'), 'm2')
await put(pathOf(demo, 'sub', 'inner.txt'), 'inner')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})

const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (msg) => {
  if (msg.type() !== 'error') return
  const text = msg.text()
  // 没有可用子图的文件/文件夹，缩略图接口按约定返回 404。
  if (text.includes('Failed to load resource') && text.includes('404')) return
  errors.push(`console: ${text}`)
})

async function goTo(...parts) {
  await page.evaluate((hash) => {
    window.location.hash = `#/${hash}`
  }, hashOf(...parts))
  await page.waitForFunction(
    (expected) => {
      try {
        return decodeURIComponent(window.location.hash).includes(expected)
      } catch {
        return false
      }
    },
    parts.join('/'),
    { timeout: 15_000 },
  )
  await page.waitForSelector('.dragon-list-row, .dragon-state:not(.dragon-state-loading)', {
    timeout: 20_000,
  })
  await page.waitForTimeout(500)
}

async function checkRow(name) {
  const row = page.locator('.dragon-list-row', { hasText: name }).first()
  // 列表复选框只在多选模式出现；进入目录后 goTo 会退出多选模式。
  if ((await page.locator('.dragon-list-row .ant-checkbox-input').count()) === 0) {
    await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
    await row.locator('.ant-checkbox-input').waitFor({ state: 'visible' })
  }
  await row.locator('.ant-checkbox-input').check({ force: true })
}

await page.goto(`${base}/files/?token=${encodeURIComponent(token)}#/${hashOf(demo, 'src')}`, {
  waitUntil: 'domcontentloaded',
})
await page.waitForSelector('.dragon-list-row', { timeout: 20_000 })

/** 粘贴会弹出进度弹窗；等弹窗关闭后再操作列表，避免遮罩拦截点击。 */
async function pasteAndWait() {
  await page.keyboard.press('Control+v')
  await page.waitForTimeout(100)
  await page
    .waitForFunction(
      () => {
        const wraps = document.querySelectorAll('.ant-modal-wrap')
        for (const wrap of wraps) {
          if (getComputedStyle(wrap).display === 'none') continue
          if (wrap.querySelector('.dragon-transfer-body')) return false
        }
        return true
      },
      null,
      { timeout: 20_000 },
    )
    .catch(() => {})
}

try {
  // 1. 单文件复制
  await checkRow('a.txt')
  await page.keyboard.press('Control+c')
  await goTo(demo, 'dest')
  await pasteAndWait()
  check('单文件复制', await waitForFile(pathOf(demo, 'dest', 'a.txt'), true))

  // 2. 同目录粘贴自动改名
  await checkRow('a.txt')
  await page.keyboard.press('Control+c')
  await pasteAndWait()
  check('同名自动改名', await waitForFile(pathOf(demo, 'dest', 'a (1).txt'), true))

  // 3. 剪切/移动
  await goTo(demo, 'src')
  await checkRow('b.txt')
  await page.keyboard.press('Control+x')
  await goTo(demo, 'dest')
  await pasteAndWait()
  check('剪切后目标存在', await waitForFile(pathOf(demo, 'dest', 'b.txt'), true))
  check('剪切后源消失', await waitForFile(pathOf(demo, 'src', 'b.txt'), false))

  // 4. 多选复制
  await goTo(demo, 'src')
  await checkRow('m1.txt')
  await checkRow('m2.txt')
  await page.keyboard.press('Control+c')
  await goTo(demo, 'dest')
  await pasteAndWait()
  const multi = await Promise.all([
    waitForFile(pathOf(demo, 'dest', 'm1.txt'), true),
    waitForFile(pathOf(demo, 'dest', 'm2.txt'), true),
  ])
  check('多选复制', multi.every(Boolean))

  // 5. 文件夹整体复制
  await goTo(demo)
  await checkRow('sub')
  await page.keyboard.press('Control+c')
  await goTo(demo, 'dest')
  await pasteAndWait()
  check('文件夹复制', await waitForFile(pathOf(demo, 'dest', 'sub', 'inner.txt'), true))

  // 6. 文件夹粘贴到自身应被拒绝
  await goTo(demo)
  await checkRow('sub')
  await page.keyboard.press('Control+c')
  await goTo(demo, 'sub')
  await pasteAndWait()
  await page.waitForTimeout(800)
  check('禁止粘贴到自身', (await exists(pathOf(demo, 'sub', 'sub'))) === false)

  // 7. 顶部菜单出现粘贴项
  await goTo(demo, 'dest')
  await page.locator('.dragon-pathbar').getByRole('button', { name: '更多', exact: true }).click()
  await page.waitForTimeout(300)
  const menuText = await page.locator('.ant-dropdown:visible').innerText()
  check('更多菜单包含粘贴', menuText.includes('粘贴'), menuText.replace(/\s+/g, ' ').slice(0, 60))
  await page.keyboard.press('Escape')
} finally {
  const deleteResponse = await fetch(`${base}/WEBDAV/${enc(demo)}`, {
    method: 'DELETE',
    headers: auth,
  })
  check('清理测试目录', deleteResponse.ok, String(deleteResponse.status))
  await browser.close()
}

check('页面无异常', errors.length === 0, errors.slice(0, 2).join(' | '))

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
