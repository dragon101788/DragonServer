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
const photoStayName = 'p-photo-stay.txt'
const photoMoveName = 'p-photo-move.txt'
const photoCopyName = 'p-photo-copy.txt'
const photoTreeName = 'p-photo-tree.txt'
const photoHtmlName = 'p-photo-html.txt'
const listStayName = 'p-list-stay.txt'
const listMoveName = 'p-list-move.txt'
const listCopyName = 'p-list-copy.txt'
const listTreeName = 'p-list-tree.txt'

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
writeFileSync(resolve(testDir, photoStayName), 'photo stay\n', 'utf8')
writeFileSync(resolve(testDir, photoMoveName), 'photo move\n', 'utf8')
writeFileSync(resolve(testDir, photoCopyName), 'photo copy\n', 'utf8')
writeFileSync(resolve(testDir, photoTreeName), 'photo tree\n', 'utf8')
writeFileSync(resolve(testDir, photoHtmlName), 'photo html\n', 'utf8')
writeFileSync(resolve(testDir, listStayName), 'list stay\n', 'utf8')
writeFileSync(resolve(testDir, listMoveName), 'list move\n', 'utf8')
writeFileSync(resolve(testDir, listCopyName), 'list copy\n', 'utf8')
writeFileSync(resolve(testDir, listTreeName), 'list tree\n', 'utf8')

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

  // ---------- 6. 照片墙：与网格一致的指针拖拽 ----------
  await page.goto(`${base}/files/#${webDir}?view=photos`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-photo-card', { timeout: 30_000 })
  await page.waitForFunction(
    (names) =>
      names.every((name) =>
        Array.from(document.querySelectorAll('.dragon-photo-card')).some(
          (node) => node.getAttribute('data-path')?.endsWith(`/${name}`),
        ),
      ),
    [photoStayName, photoMoveName, photoCopyName, photoTreeName, photoHtmlName, 'target'],
    { timeout: 30_000 },
  )
  check('照片墙加载测试文件', true)
  const photoCard = (name) => page.locator(`.dragon-photo-card[data-path$="/${name}"]`)
  const photoDraggable = await photoCard(photoMoveName).getAttribute('draggable')
  check('照片墙云盘卡片关闭 HTML5 draggable', photoDraggable === 'false', String(photoDraggable))

  const photoBase = await page.evaluate(() => ({ ...window.__dragMock }))
  // 拖到非文件夹照片上：无操作、不触发拖出下载
  await pointerDrag(photoCard(photoStayName), photoCard(photoMoveName))
  await page.waitForTimeout(300)
  const photoNoopMock = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '照片墙拖到同目录照片上零下载',
    photoNoopMock.dragOut === photoBase.dragOut
      && existsSync(resolve(testDir, photoStayName)),
    JSON.stringify(photoNoopMock),
  )

  const photoMoveResult = await pointerDrag(photoCard(photoMoveName), photoCard('target'))
  check(
    '照片墙拖到文件夹显示移动高亮',
    photoMoveResult.highlighted && photoMoveResult.hint === '移动到这里',
    String(photoMoveResult.hint),
  )
  const photoMoved = await waitForFile(resolve(targetDir, photoMoveName))
  check('照片墙指针拖拽完成移动', photoMoved && !existsSync(resolve(testDir, photoMoveName)))

  const photoCopyResult = await pointerDrag(photoCard(photoCopyName), photoCard('target'), { ctrl: true })
  check(
    '照片墙 Ctrl 拖拽显示复制高亮',
    photoCopyResult.highlighted && photoCopyResult.hint === '复制到这里',
    String(photoCopyResult.hint),
  )
  const photoCopied = await waitForFile(resolve(targetDir, photoCopyName))
  check('照片墙指针 Ctrl 拖拽完成复制', photoCopied && existsSync(resolve(testDir, photoCopyName)))

  const photoTreeResult = await pointerDrag(photoCard(photoTreeName), treeRow)
  check(
    '照片墙拖到目录树显示移动高亮',
    photoTreeResult.highlighted && photoTreeResult.hint === '移动到这里',
    String(photoTreeResult.hint),
  )
  const photoTreeMoved = await waitForFile(resolve(targetDir, photoTreeName))
  check('照片墙指针拖到目录树完成移动', photoTreeMoved && !existsSync(resolve(testDir, photoTreeName)))

  const photoAfterInternal = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '照片墙站内拖拽不触发拖出下载',
    photoAfterInternal.dragOut === photoBase.dragOut,
    JSON.stringify(photoAfterInternal),
  )

  // 移出窗口才触发 dragOut；出窗后松手取消
  await photoCard(photoStayName).scrollIntoViewIfNeeded()
  const photoOutResult = await page.evaluate((name) => {
    const el = document.querySelector(`.dragon-photo-card[data-path$="/${name}"]`)
    if (!el) return { ok: false }
    const rect = el.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const pointerId = 88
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
  }, photoStayName)
  await page.waitForTimeout(150)
  const photoAfterLeave = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '照片墙窗口内移动显示拖拽标签且不触发拖出',
    photoOutResult.ok
      && photoOutResult.ghostInside
      && photoOutResult.beforeLeave.dragOut === photoBase.dragOut,
    JSON.stringify(photoOutResult.beforeLeave),
  )
  check(
    '照片墙移出窗口才调用 dragOut',
    photoAfterLeave.dragOut === photoBase.dragOut + 1,
    `${photoBase.dragOut} -> ${photoAfterLeave.dragOut}`,
  )
  await page.evaluate(() => {
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 88,
        pointerType: 'mouse',
        button: 0,
        clientX: -20,
        clientY: 100,
      }),
    )
  })
  await page.waitForTimeout(150)
  const photoAfterUp = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '照片墙出窗后松手立即取消拖出',
    photoAfterUp.cancel === photoBase.cancel + 1,
    `${photoBase.cancel} -> ${photoAfterUp.cancel}`,
  )
  check(
    '照片墙拖拽后不残留状态',
    (await page.locator('.drop-target, .drag-source').count()) === 0,
  )

  // ---------- 7. 列表视图：与网格一致的指针拖拽 ----------
  await page.goto(`${base}/files/#${webDir}?view=list`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-list-row', { timeout: 30_000 })
  await page.waitForFunction(
    (names) =>
      names.every((name) =>
        Array.from(document.querySelectorAll('.dragon-list-row')).some(
          (node) => node.getAttribute('data-path')?.endsWith(`/${name}`),
        ),
      ),
    [listStayName, listMoveName, listCopyName, listTreeName, 'target'],
    { timeout: 30_000 },
  )
  check('列表视图加载测试文件', true)
  const listRow = (name) => page.locator(`.dragon-list-row[data-path$="/${name}"]`)
  const listDraggable = await listRow(listMoveName).getAttribute('draggable')
  check('列表云盘文件行关闭 HTML5 draggable', listDraggable === 'false', String(listDraggable))

  const listBase = await page.evaluate(() => ({ ...window.__dragMock }))
  // 拖到同目录文件行上：无操作、不触发拖出下载
  await pointerDrag(listRow(listStayName), listRow(listMoveName))
  await page.waitForTimeout(300)
  const listNoopMock = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '列表拖到同目录文件行零下载',
    listNoopMock.dragOut === listBase.dragOut && existsSync(resolve(testDir, listStayName)),
    JSON.stringify(listNoopMock),
  )

  const listMoveResult = await pointerDrag(listRow(listMoveName), listRow('target'))
  check(
    '列表拖到文件夹行显示移动高亮',
    listMoveResult.highlighted && listMoveResult.hint === '移动到这里',
    String(listMoveResult.hint),
  )
  const listMoved = await waitForFile(resolve(targetDir, listMoveName))
  check('列表指针拖拽完成移动', listMoved && !existsSync(resolve(testDir, listMoveName)))

  const listCopyResult = await pointerDrag(listRow(listCopyName), listRow('target'), { ctrl: true })
  check(
    '列表 Ctrl 拖拽显示复制高亮',
    listCopyResult.highlighted && listCopyResult.hint === '复制到这里',
    String(listCopyResult.hint),
  )
  const listCopied = await waitForFile(resolve(targetDir, listCopyName))
  check('列表指针 Ctrl 拖拽完成复制', listCopied && existsSync(resolve(testDir, listCopyName)))

  const listTreeResult = await pointerDrag(listRow(listTreeName), treeRow)
  check(
    '列表拖到目录树显示移动高亮',
    listTreeResult.highlighted && listTreeResult.hint === '移动到这里',
    String(listTreeResult.hint),
  )
  const listTreeMoved = await waitForFile(resolve(targetDir, listTreeName))
  check('列表指针拖到目录树完成移动', listTreeMoved && !existsSync(resolve(testDir, listTreeName)))

  const listAfterInternal = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '列表站内拖拽不触发拖出下载',
    listAfterInternal.dragOut === listBase.dragOut,
    JSON.stringify(listAfterInternal),
  )

  // 出窗触发 dragOut / 松手取消
  await listRow(listStayName).scrollIntoViewIfNeeded()
  const listOutResult = await page.evaluate((name) => {
    const el = document.querySelector(`.dragon-list-row[data-path$="/${name}"]`)
    if (!el) return { ok: false }
    const rect = el.getBoundingClientRect()
    const x = rect.left + 120
    const y = rect.top + rect.height / 2
    const pointerId = 99
    const target = el.querySelector('.dragon-file-name') || el
    target.dispatchEvent(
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
        clientY: y + 4,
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
  }, listStayName)
  await page.waitForTimeout(150)
  const listAfterLeave = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '列表窗口内移动显示拖拽标签且不触发拖出',
    listOutResult.ok
      && listOutResult.ghostInside
      && listOutResult.beforeLeave.dragOut === listBase.dragOut,
    JSON.stringify(listOutResult.beforeLeave),
  )
  check(
    '列表移出窗口才调用 dragOut',
    listAfterLeave.dragOut === listBase.dragOut + 1,
    `${listBase.dragOut} -> ${listAfterLeave.dragOut}`,
  )
  await page.evaluate(() => {
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 99,
        pointerType: 'mouse',
        button: 0,
        clientX: -20,
        clientY: 100,
      }),
    )
  })
  await page.waitForTimeout(150)
  const listAfterUp = await page.evaluate(() => ({ ...window.__dragMock }))
  check(
    '列表出窗后松手立即取消拖出',
    listAfterUp.cancel === listBase.cancel + 1,
    `${listBase.cancel} -> ${listAfterUp.cancel}`,
  )
  check(
    '列表拖拽后不残留状态',
    (await page.locator('.drop-target, .drag-source').count()) === 0,
  )

  // ---------- 7b. 右键菜单位置：靠近屏幕底部/右侧时不被裁掉 ----------
  await listRow(listStayName).evaluate((el) => {
    const rect = el.getBoundingClientRect()
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: window.innerWidth - 4,
        clientY: window.innerHeight - 4,
      }),
    )
    return rect.top
  })
  await page.waitForSelector('.dragon-context-menu', { timeout: 10_000 })
  const menuRect = await page.locator('.dragon-context-menu').evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      vw: window.innerWidth,
      vh: window.innerHeight,
      height: rect.height,
    }
  })
  check(
    '靠右下角右键菜单完整显示在视口内',
    menuRect.left >= 0
      && menuRect.top >= 0
      && menuRect.right <= menuRect.vw
      && menuRect.bottom <= menuRect.vh,
    JSON.stringify(menuRect),
  )
  await page.mouse.click(4, 4)
  await page.waitForTimeout(200)

  // ---------- 8. 照片墙：浏览器 HTML5 拖拽回退路径 ----------
  // 模拟非桌面端（没有 dragOut 桥），卡片应恢复 draggable 并走 HTML5 拖拽。
  await page.evaluate(() => {
    delete window.dragonDesktop.dragOut
  })
  await page.goto(`${base}/files/#${webDir}?view=grid`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-card', { timeout: 30_000 })
  await page.goto(`${base}/files/#${webDir}?view=photos`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-photo-card', { timeout: 30_000 })
  const htmlDraggable = await photoCard(photoHtmlName).getAttribute('draggable')
  check('无桌面桥时照片墙卡片可 HTML5 拖拽', htmlDraggable === 'true', String(htmlDraggable))
  await photoCard(photoHtmlName).dragTo(photoCard('target'))
  const photoHtmlMoved = await waitForFile(resolve(targetDir, photoHtmlName))
  check('照片墙 HTML5 拖拽完成移动', photoHtmlMoved && !existsSync(resolve(testDir, photoHtmlName)))
  check(
    '照片墙 HTML5 拖拽后不残留高亮',
    (await page.locator('.dragon-photo-card.drop-target, .dragon-photo-card.drag-source').count()) === 0,
  )

  // ---------- 9. 照片墙：系统文件拖入文件夹 ----------
  const photoUploadFolder = `${webDir}/target`
  const photoDroppedName = 'p-photo-dropped.txt'
  const photoDropResult = await page.evaluate(
    ({ folderPath, file }) => {
      const target = document.querySelector(`.dragon-photo-card[data-path="${folderPath}"]`)
      if (!target) return { ok: false, reason: 'folder card missing' }
      const data = new DataTransfer()
      data.items.add(new File([file.text], file.name, { type: 'text/plain' }))
      target.dispatchEvent(
        new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }),
      )
      const highlighted = target.classList.contains('drop-target')
      const hint = target.getAttribute('data-drop-hint')
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }),
      )
      return { ok: true, highlighted, hint }
    },
    { folderPath: photoUploadFolder, file: { name: photoDroppedName, text: 'photo upload\n' } },
  )
  check(
    '照片墙接收系统文件显示上传高亮',
    photoDropResult.ok && photoDropResult.highlighted && photoDropResult.hint === '上传到这里',
    String(photoDropResult.hint ?? photoDropResult.reason),
  )
  const photoUploaded = await waitForFile(resolve(targetDir, photoDroppedName), 40_000)
  check('照片墙系统文件上传到文件夹', photoUploaded)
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
