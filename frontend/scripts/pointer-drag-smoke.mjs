// 桌面端云盘文件「指针拖拽」冒烟测试（模拟 DragonClient 桥）：
// 1. 窗口内拖到文件夹 = 站内移动，不触发 dragOut 下载/进度条；
// 2. Ctrl 拖拽 = 复制并显示「复制到这里」；
// 3. 拖到目录树节点 = 移动；
// 4. 同目录空白处松手 = 无操作、零下载；
// 5. 指针移出窗口才调用 dragOut，移出后松手立即 cancelDragOut。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const stamp = Date.now()
const testName = `pointer-drag-smoke-${stamp}`
const testDir = resolve(root, 'workspace', testName)
const targetDir = resolve(testDir, 'target')
const webDir = `/DragonServer服务目录/workspace/${testName}`
const movedName = 'p-move.txt'
const copiedName = 'p-copy.txt'
const treeName = 'p-tree.txt'
const stayName = 'p-stay.txt'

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

async function waitForFile(file, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (existsSync(file)) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
  }
  return false
}

const token = makeToken()
mkdirSync(targetDir, { recursive: true })
writeFileSync(resolve(testDir, movedName), 'move\n', 'utf8')
writeFileSync(resolve(testDir, copiedName), 'copy\n', 'utf8')
writeFileSync(resolve(testDir, treeName), 'tree\n', 'utf8')
writeFileSync(resolve(testDir, stayName), 'stay\n', 'utf8')

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript((value) => {
  localStorage.setItem('dragon.token', value)
  window.__dragMock = { dragOut: 0, cancel: 0, start: 0 }
  window.dragonDesktop = {
    isDesktop: true,
    dragOut: async () => {
      window.__dragMock.dragOut += 1
      return { ok: true, count: 1 }
    },
    startDragOut: async () => {
      window.__dragMock.start += 1
      return { ok: true, dragged: true }
    },
    cancelDragOut: async () => {
      window.__dragMock.cancel += 1
      return { ok: true }
    },
    onDragOutProgress: () => {},
    offDragOutProgress: () => {},
    resolveDragOut: async () => ({ entries: [], active: false }),
    pathsForFiles: () => [],
  }
}, token)
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const card = (name) => page.locator(`.dragon-file-card[data-path$="/${name}"]`)

/** 真实鼠标指针拖拽（卡片已关闭 draggable，走 pointer 事件）。 */
async function pointerDrag(sourceLocator, targetLocator, { ctrl = false } = {}) {
  await sourceLocator.scrollIntoViewIfNeeded()
  await targetLocator.scrollIntoViewIfNeeded()
  const from = await sourceLocator.boundingBox()
  const to = await targetLocator.boundingBox()
  if (!from || !to) throw new Error('无法获取拖拽坐标')
  if (ctrl) await page.keyboard.down('Control')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 })
  const hint = await targetLocator.getAttribute('data-drop-hint')
  const highlighted = await targetLocator.evaluate((el) => el.classList.contains('drop-target'))
  await page.mouse.up()
  if (ctrl) await page.keyboard.up('Control')
  return { hint, highlighted }
}

try {
  await page.goto(`${base}/files/#${webDir}?view=grid`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-card', { timeout: 30_000 })
  await page.waitForFunction(
    (names) =>
      names.every((name) =>
        Array.from(document.querySelectorAll('.dragon-file-card .dragon-card-name')).some(
          (node) => node.textContent === name,
        ),
      ),
    [movedName, copiedName, treeName, stayName, 'target'],
    { timeout: 30_000 },
  )
  check('网格视图加载测试文件', true)

  const dragable = await card(movedName).getAttribute('draggable')
  check('云盘文件卡片关闭 HTML5 draggable', dragable === 'false', String(dragable))

  // ---------- 1. 同目录空白处松手：无操作、不触发拖出 ----------
  const gridBox = await page.locator('.dragon-file-grid-virtual').boundingBox()
  const stayBox = await card(stayName).boundingBox()
  if (!gridBox || !stayBox) throw new Error('无法获取网格位置')
  await page.mouse.move(stayBox.x + stayBox.width / 2, stayBox.y + stayBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(gridBox.x + gridBox.width - 20, gridBox.y + 4, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const mockAfterStay = await page.evaluate(() => ({ ...window.__dragMock }))
  const modalVisible = await page.locator('.ant-modal').filter({ hasText: '正在准备拖出' }).count()
  check('同目录空白松手零下载', mockAfterStay.dragOut === 0 && mockAfterStay.start === 0, JSON.stringify(mockAfterStay))
  check('同目录空白松手不弹进度条', modalVisible === 0)
  check('文件仍留在原目录', existsSync(resolve(testDir, stayName)) && !existsSync(resolve(targetDir, stayName)))

  // ---------- 2. 拖到文件夹卡片：移动 ----------
  const moveResult = await pointerDrag(card(movedName), card('target'))
  check('拖到文件夹显示移动高亮', moveResult.highlighted && moveResult.hint === '移动到这里', String(moveResult.hint))
  const moved = await waitForFile(resolve(targetDir, movedName))
  check('指针拖拽完成站内移动', moved && !existsSync(resolve(testDir, movedName)))
  const mockAfterMove = await page.evaluate(() => ({ ...window.__dragMock }))
  check('站内移动不触发拖出下载', mockAfterMove.dragOut === 0, JSON.stringify(mockAfterMove))

  // ---------- 3. Ctrl 拖拽到文件夹：复制 ----------
  const copyResult = await pointerDrag(card(copiedName), card('target'), { ctrl: true })
  check('Ctrl 拖拽显示复制高亮', copyResult.highlighted && copyResult.hint === '复制到这里', String(copyResult.hint))
  const copied = await waitForFile(resolve(targetDir, copiedName))
  check('指针 Ctrl 拖拽完成站内复制', copied && existsSync(resolve(testDir, copiedName)))

  // ---------- 4. 拖到目录树节点：移动 ----------
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.dragon-tree-label')).some(
        (node) => node.textContent === 'target',
      ),
    null,
    { timeout: 20_000 },
  )
  const treeRow = page
    .locator('.dragon-tree-row')
    .filter({ has: page.locator('.dragon-tree-label', { hasText: /^target$/ }) })
    .first()
  const treeResult = await pointerDrag(card(treeName), treeRow)
  check('拖到目录树显示移动高亮', treeResult.highlighted && treeResult.hint === '移动到这里', String(treeResult.hint))
  const treeMoved = await waitForFile(resolve(targetDir, treeName))
  check('指针拖到目录树完成移动', treeMoved && !existsSync(resolve(testDir, treeName)))

  // ---------- 5. 指针移出窗口才触发 dragOut；出窗后松手取消 ----------
  // 使用合成 pointer 事件（真实鼠标无法移出 headless 视口）。
  await card(stayName).scrollIntoViewIfNeeded()
  const baseCounts = await page.evaluate(() => ({ ...window.__dragMock }))
  const outResult = await page.evaluate((name) => {
    const el = document.querySelector(`.dragon-file-card[data-path$="/${name}"]`)
    if (!el) return { ok: false }
    const rect = el.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const pointerId = 77
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: 'mouse',
        button: 0,
        clientX: x,
        clientY: y,
      }),
    )
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerId,
        pointerType: 'mouse',
        clientX: x + 30,
        clientY: y + 10,
      }),
    )
    const beforeLeave = { ...window.__dragMock }
    const ghostInside = Boolean(document.querySelector('.dragon-drag-ghost-pointer'))
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerId,
        pointerType: 'mouse',
        clientX: -20,
        clientY: y,
      }),
    )
    return { ok: true, beforeLeave, ghostInside }
  }, stayName)
  await page.waitForTimeout(150)
  const afterLeave = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '窗口内移动显示拖拽标签且不触发拖出',
    outResult.ok && outResult.ghostInside && outResult.beforeLeave.dragOut === baseCounts.dragOut,
    JSON.stringify(outResult.beforeLeave),
  )
  check(
    '移出窗口才调用 dragOut',
    afterLeave.dragOut === baseCounts.dragOut + 1,
    `${baseCounts.dragOut} -> ${afterLeave.dragOut}`,
  )
  await page.evaluate(() => {
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 77,
        pointerType: 'mouse',
        button: 0,
        clientX: -20,
        clientY: 100,
      }),
    )
  })
  await page.waitForTimeout(150)
  const afterUp = await page.evaluate(() => ({ ...window.__dragMock, dragging: document.body.classList.contains('dragon-pointer-dragging') || document.body.classList.contains('dragon-marquee-active') }))
  check(
    '出窗后松手立即取消拖出',
    afterUp.cancel === baseCounts.cancel + 1,
    `${baseCounts.cancel} -> ${afterUp.cancel}`,
  )
  check('拖拽后不残留状态', (await page.locator('.drop-target, .drag-source').count()) === 0 && !afterUp.dragging)
  check('取消后文件仍在原目录', existsSync(resolve(testDir, stayName)))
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
console.log('POINTER DRAG SMOKE OK')
