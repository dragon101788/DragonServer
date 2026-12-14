// 桌面端体验冒烟：
// 1. 网格框选后右键删除作用于整个选区（修复只删一个）；
// 2. 右键未选中项改为只选它；批量「移动到…」；
// 3. Shift+点击范围选择、方向键/Enter/F5/Alt+↑；
// 4. 个人设置「双击打开」在网格和列表生效，并持久化。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const stamp = Date.now()
const testName = `desktop-ux-smoke-${stamp}`
const testDir = resolve(root, 'workspace', testName)
const delDir = resolve(testDir, 'del')
const moveDir = resolve(testDir, 'move')
const moveTarget = resolve(moveDir, 'target')
const uxDir = resolve(testDir, 'ux')
const uxFolder = resolve(uxDir, 'folder')
const webRoot = `/DragonServer服务目录/workspace/${testName}`

function makeToken() {
  return execFileSync(
    python,
    ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

async function waitFor(predicate, timeout = 20_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return true
    await new Promise((done) => setTimeout(done, 150))
  }
  return false
}

// ---------- 准备测试目录 ----------
mkdirSync(delDir, { recursive: true })
for (const name of ['x.txt', 'y.txt', 'z.txt']) {
  writeFileSync(resolve(delDir, name), `${name} content\n`, 'utf8')
}
mkdirSync(moveTarget, { recursive: true })
for (const name of ['m1.txt', 'm2.txt']) {
  writeFileSync(resolve(moveDir, name), `${name} content\n`, 'utf8')
}
mkdirSync(uxFolder, { recursive: true })
writeFileSync(resolve(uxFolder, 'inner.txt'), 'inner\n', 'utf8')
for (const name of ['n1.txt', 'n2.txt', 'n3.txt', 'n4.txt']) {
  writeFileSync(resolve(uxDir, name), `${name} content\n`, 'utf8')
}

const token = makeToken()
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript((value) => {
  localStorage.setItem('dragon.token', value)
}, token)
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const card = (name) => page.locator(`.dragon-file-card[data-path$="/${name}"]`)
const listRow = (name) =>
  page.locator('.dragon-list-row').filter({
    has: page.locator('.name-text', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }),
  })
const selectedCount = () => page.locator('.dragon-file-card.selected, .dragon-list-row.selected').count()
const viewerCount = () => page.locator('.dragon-doc-viewer').count()
const contextMenu = () => page.locator('.dragon-context-menu')

async function gotoGrid(webDir) {
  await page.goto(`${base}/files/#${webDir}?view=grid`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-card', { timeout: 30_000 })
  await page.waitForSelector('.dragon-tree', { timeout: 20_000 })
}

async function openInterfaceTab() {
  await page.locator('.dragon-tree button[aria-label="设置"]').click()
  const drawer = page.locator('.ant-drawer-section')
  await drawer.waitFor({ timeout: 15_000 })
  await drawer.locator('.ss-nav').getByText('界面', { exact: true }).click()
  await drawer.locator('.ant-select').first().waitFor({ timeout: 10_000 })
  return drawer
}

async function chooseOpenMode(drawer, label) {
  await drawer.locator('.ant-select').nth(1).click()
  const option = page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    .filter({ hasText: label })
    .first()
  await option.waitFor({ timeout: 10_000 })
  await option.click()
}

async function closeDrawer(drawer) {
  await drawer.locator('.ant-drawer-close').click()
  await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'), null, {
    timeout: 10_000,
  })
}

async function closePreview() {
  await page.locator('.dragon-doc-actions button[aria-label="关闭"]').first().click()
  await page.waitForFunction(() => !document.querySelector('.dragon-doc-viewer'), null, {
    timeout: 10_000,
  })
}

try {
  // ---------- A. 框选 + 右键批量删除 ----------
  await gotoGrid(`${webRoot}/del`)
  for (const name of ['x.txt', 'y.txt', 'z.txt']) {
    await card(name).waitFor({ timeout: 15_000 })
  }
  const gridBoxA = await page.locator('.dragon-file-grid-virtual').boundingBox()
  const xBox = await card('x.txt').boundingBox()
  const yBox = await card('y.txt').boundingBox()
  if (!gridBoxA || !xBox || !yBox) throw new Error('无法获取 A 阶段卡片位置')
  const leftBox = xBox.x <= yBox.x ? xBox : yBox
  const rightBox = xBox.x <= yBox.x ? yBox : xBox
  const startA = { x: leftBox.x + 5, y: gridBoxA.y + 3 }
  const endA = { x: rightBox.x + rightBox.width - 5, y: rightBox.y + rightBox.height - 10 }
  await page.mouse.move(startA.x, startA.y)
  await page.mouse.down()
  await page.mouse.move(endA.x, endA.y, { steps: 8 })
  await page.mouse.up()
  await waitFor(async () => (await selectedCount()) === 2)
  check('框选两个文件', (await selectedCount()) === 2, String(await selectedCount()))

  await card('x.txt').click({ button: 'right' })
  await contextMenu().waitFor({ timeout: 10_000 })
  const batchText = await contextMenu().innerText()
  check('右键选中项显示批量菜单', batchText.includes('已选 2 项'), batchText.replace(/\s+/g, ' '))
  await contextMenu().locator('.ant-menu-item', { hasText: /^删除$/ }).click()
  await page.waitForSelector('.ant-modal-confirm', { timeout: 10_000 })
  const confirmTitle = await page.locator('.ant-modal-confirm-title').innerText()
  check('删除确认显示选中数量', confirmTitle.includes('2'), confirmTitle)
  await page.locator('.ant-modal-confirm-btns .ant-btn-primary').click()
  const deleted = await waitFor(
    () => !existsSync(resolve(delDir, 'x.txt')) && !existsSync(resolve(delDir, 'y.txt')),
  )
  check(
    '批量删除作用于整个选区',
    deleted && existsSync(resolve(delDir, 'z.txt')),
  )

  // ---------- B. 右键未选中项 + 批量移动到… ----------
  await gotoGrid(`${webRoot}/move`)
  await card('target').waitFor({ timeout: 15_000 })
  await card('m1.txt').click({ modifiers: ['Control'] })
  await card('m2.txt').click({ button: 'right' })
  await contextMenu().waitFor({ timeout: 10_000 })
  const singleMenuText = await contextMenu().innerText()
  check(
    '右键未选中项改为只选它并弹单条菜单',
    (await selectedCount()) === 1
      && !singleMenuText.includes('已选 2 项')
      && (await card('m2.txt').evaluate((el) => el.classList.contains('selected'))),
  )
  await page.keyboard.press('Escape')
  await waitFor(async () => (await contextMenu().count()) === 0)

  await card('m1.txt').click({ modifiers: ['Control'] })
  await card('m1.txt').click({ button: 'right' })
  await contextMenu().waitFor({ timeout: 10_000 })
  await contextMenu().getByText('移动到…', { exact: true }).click()
  const modal = page.locator('.ant-modal-content, .ant-modal-container').first()
  await modal.waitFor({ timeout: 15_000 })
  const modalTitle = await page.locator('.ant-modal-title').innerText()
  check('批量移动对话框标题', modalTitle.includes('移动选中的 2 项'), modalTitle)
  await page.locator('.dragon-dest-item').filter({ hasText: 'target' }).click()
  await page.waitForFunction(
    () => {
      const button = document.querySelector('.ant-modal-footer .ant-btn-primary')
      return button && !button.hasAttribute('disabled')
    },
    null,
    { timeout: 10_000 },
  )
  await page.locator('.ant-modal-footer .ant-btn-primary').click()
  const moved = await waitFor(
    () =>
      existsSync(resolve(moveTarget, 'm1.txt'))
      && existsSync(resolve(moveTarget, 'm2.txt'))
      && !existsSync(resolve(moveDir, 'm1.txt'))
      && !existsSync(resolve(moveDir, 'm2.txt')),
  )
  check('批量移动到目标文件夹', moved)

  // ---------- C. 打开方式设置、Shift 范围、键盘 ----------
  await gotoGrid(`${webRoot}/ux`)
  await card('n1.txt').waitFor({ timeout: 15_000 })
  let drawer = await openInterfaceTab()
  await chooseOpenMode(drawer, '双击打开')
  await page.waitForFunction(
    () => (localStorage.getItem('dragon.theme') || '').includes('"fileOpenMode":"double"'),
    null,
    { timeout: 10_000 },
  )
  await closeDrawer(drawer)
  check('个人设置切换为双击打开并持久化', true)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-card', { timeout: 30_000 })
  await page.waitForTimeout(400)
  await card('n1.txt').click()
  await page.waitForTimeout(400)
  check(
    '网格双击模式：单击只选中不打开',
    (await selectedCount()) === 1 && (await viewerCount()) === 0,
  )
  await card('n1.txt').dblclick()
  await page.waitForSelector('.dragon-doc-viewer', { timeout: 15_000 })
  check('网格双击模式：双击打开文件', true)
  await closePreview()

  // Shift+点击范围
  await card('n1.txt').click()
  await card('n3.txt').click({ modifiers: ['Shift'] })
  const order = await page.locator('.dragon-file-card').evaluateAll((cards) =>
    cards.map((item) => item.getAttribute('data-path') || ''),
  )
  const i1 = order.findIndex((path) => path.endsWith('/n1.txt'))
  const i3 = order.findIndex((path) => path.endsWith('/n3.txt'))
  const expectedRange = Math.abs(i3 - i1) + 1
  await waitFor(async () => (await selectedCount()) === expectedRange)
  check('Shift+点击范围选择', (await selectedCount()) === expectedRange, `${await selectedCount()}/${expectedRange}`)

  // 空白处单击清除
  const gridBoxC = await page.locator('.dragon-file-grid-virtual').boundingBox()
  if (!gridBoxC) throw new Error('无法获取 C 阶段网格位置')
  await page.mouse.click(gridBoxC.x + 40, gridBoxC.y + 3)
  await waitFor(async () => (await selectedCount()) === 0)
  check('空白处单击清除选择', (await selectedCount()) === 0)

  // 方向键导航 + Enter
  await card('n1.txt').click()
  const nextIndex = i1 + 1 < order.length ? i1 + 1 : i1 - 1
  const nextPath = order[nextIndex]
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(
    (expected) => document.querySelector('.dragon-file-card.active')?.getAttribute('data-path') === expected,
    nextPath,
    { timeout: 5000 },
  )
  check('方向键移动选中项', true)
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(
    (expected) => document.querySelector('.dragon-file-card.active')?.getAttribute('data-path') === expected,
    order[i1],
    { timeout: 5000 },
  )
  await page.keyboard.press('Enter')
  await page.waitForSelector('.dragon-doc-viewer', { timeout: 15_000 })
  check('Enter 打开选中文件', true)
  await closePreview()

  // F5 不刷新页面
  await card('n1.txt').click()
  await page.evaluate(() => {
    window.__dragonF5Marker = 1
  })
  await page.keyboard.press('F5')
  await page.waitForTimeout(600)
  const marker = await page.evaluate(() => window.__dragonF5Marker)
  check('F5 刷新目录而不重载页面', marker === 1)

  // Alt+↑ 返回上级
  await card('folder').dblclick()
  await page.waitForFunction(() => location.hash.includes('/ux/folder'), null, { timeout: 10_000 })
  await page.waitForSelector('.dragon-file-card', { timeout: 15_000 })
  await page.keyboard.press('Alt+ArrowUp')
  await page.waitForFunction(() => !location.hash.includes('/folder'), null, { timeout: 10_000 })
  await card('n1.txt').waitFor({ timeout: 15_000 })
  check('Alt+↑ 返回上级目录', true)

  // 列表视图：双击打开模式
  await page.locator('.dragon-pathbar button[aria-label="列表"]').click()
  await page.waitForSelector('.dragon-list-row', { timeout: 15_000 })
  await listRow('n1.txt').locator('.dragon-file-name').click()
  await page.waitForTimeout(400)
  check(
    '列表双击模式：单击只选中不打开',
    (await selectedCount()) === 1 && (await viewerCount()) === 0,
  )
  await listRow('n1.txt').locator('.dragon-file-name').dblclick()
  await page.waitForSelector('.dragon-doc-viewer', { timeout: 15_000 })
  check('列表双击模式：双击打开文件', true)
  await closePreview()

  // 切回网格并改回自动（浏览器 = 单击打开）
  await page.locator('.dragon-pathbar button[aria-label="网格"]').click()
  await page.waitForSelector('.dragon-file-card', { timeout: 15_000 })
  drawer = await openInterfaceTab()
  await chooseOpenMode(drawer, '自动')
  await closeDrawer(drawer)
  await page.waitForFunction(
    () => (localStorage.getItem('dragon.theme') || '').includes('"fileOpenMode":"auto"'),
    null,
    { timeout: 10_000 },
  )
  await card('n2.txt').click()
  await page.waitForSelector('.dragon-doc-viewer', { timeout: 15_000 })
  check('自动模式在浏览器中恢复单击打开', true)
  await closePreview()
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  const benign = pageErrors.filter(
    (item) =>
      !item.includes('favicon')
      && !item.includes('Failed to load resource')
      && !item.includes('net::ERR_ABORTED'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
  rmSync(testDir, { recursive: true, force: true })
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('DESKTOP UX SMOKE OK')
