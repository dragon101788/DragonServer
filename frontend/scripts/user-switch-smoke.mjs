import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

// 用两个真实账号验证：A 登录并加载目录后退出，B 登录不能看到 A 的缓存内容。
const userA = { name: 'phoebe', password: 'phoebe', marker: 'How.to.Train.Your.Dragon' }
const userB = { name: 'guest', password: 'guest', marker: userA.marker }

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

async function login(user) {
  await page.waitForSelector('input[autocomplete="username"]', { timeout: 20_000 })
  await page.locator('input[autocomplete="username"]').fill(user.name)
  await page.locator('input[autocomplete="current-password"]').fill(user.password)
  await page.getByRole('button', { name: /登\s*录/ }).click()
  await page.waitForSelector('.dragon-tree', { timeout: 20_000 })
  // 等目录树/列表的首批请求落地
  await page.waitForTimeout(1500)
}

try {
  await page.goto(`${base}/file/`, { waitUntil: 'domcontentloaded' })
  await login(userA)

  const sidebarA = await page.locator('.dragon-tree').innerText()
  check('账号 A 的目录树已加载', sidebarA.includes(userA.marker), sidebarA.replace(/\s+/g, ' ').slice(0, 80))

  const storageBefore = await page.evaluate(() => ({
    token: localStorage.getItem('dragon.token'),
    tree: Object.keys(localStorage).filter((key) => key.startsWith('dragon.treeExpanded')),
  }))
  check('账号 A 的目录树展开状态按用户命名', storageBefore.tree.includes(`dragon.treeExpanded:${userA.name}`))

  await page.getByRole('button', { name: '退出登录' }).click()
  await page.waitForSelector('input[autocomplete="username"]', { timeout: 10_000 })

  const storageAfter = await page.evaluate(() => ({
    token: localStorage.getItem('dragon.token'),
    tree: Object.keys(localStorage).filter((key) => key.startsWith('dragon.treeExpanded')),
  }))
  check('退出后 token 已清除', !storageAfter.token)
  check('退出后目录树展开状态已清除', storageAfter.tree.length === 0, storageAfter.tree.join(','))

  await login(userB)
  const sidebarB = await page.locator('.dragon-tree').innerText()
  const bodyB = await page.locator('body').innerText()
  check('账号 B 的侧栏不含账号 A 的目录', !sidebarB.includes(userB.marker), sidebarB.replace(/\s+/g, ' ').slice(0, 80))
  check('账号 B 的页面不含账号 A 的内容', !bodyB.includes(userB.marker))
  check('账号 B 已登录', (await page.evaluate(() => localStorage.getItem('dragon.token'))) != null)
  check('无页面异常', pageErrors.length === 0, pageErrors.join('; '))
} finally {
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exit(1)
